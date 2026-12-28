// GW-502: the gateway-side WebRTC carrier upgrade and fallback, driven with a fake carrier, a fake session and
// fake timers: carrier off stays pure WebSocket, carrier on reaches dc, failures stay on the WebSocket, and a
// DataChannel drop reuses the 1006 reconnect path without leaking peers or timers.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { b64u } from "../../src/e2e/credentials.ts";
import type { RecordTransport } from "../../src/e2e/session.ts";
import type { SignalMessage } from "../../src/e2e/signal.ts";
import {
  CARRIER_LABEL,
  type CarrierChannel,
  type CarrierLoader,
  type CarrierPeer,
  type CarrierPhase,
  type CarrierProvider,
} from "../../src/e2e/webrtc-carrier.ts";
import { parseConfig, type GatewayConfig } from "../../src/gateway/config.ts";
import { carrierUpgrade } from "../../src/gateway/main.ts";
import { identityLabel } from "../../src/gateway/observability.ts";
import { GatewayRuntime, type GatewayTimers, type PhoneSession } from "../../src/gateway/runtime.ts";
import type { GatewayStatus } from "../../src/gateway/status.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 16; turn += 1) await Promise.resolve();
};

/** Timers the test drives by hand, like runtime.test.ts. */
class Clock implements GatewayTimers {
  #now = 0;
  #next = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = ++this.#next;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.#timers.delete(handle as unknown as number);
  }

  get pending(): number[] {
    return [...this.#timers.values()].map((timer) => timer.at - this.#now).sort((left, right) => left - right);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    await flush();
    for (;;) {
      const due = [...this.#timers.entries()].filter(([, timer]) => timer.at <= target).sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.#now = due[1].at;
      due[1].fn();
      await flush();
    }
    this.#now = target;
    await flush();
  }
}

class FakeChannel implements CarrierChannel {
  readonly label: string;
  readyState = "connecting";
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: Uint8Array[] = [];

  constructor(label: string) {
    this.label = label;
  }

  get closed(): boolean {
    return this.readyState === "closed";
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = "closed";
  }

  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  drop(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeer implements CarrierPeer {
  channel: FakeChannel | null = null;
  closed = false;

  createChannel(label: string): CarrierChannel {
    this.channel = new FakeChannel(label);
    return this.channel;
  }

  onChannel(): void {}

  async offer(): Promise<string> {
    return "v=0\r\na=candidate:1 1 udp 1 10.0.0.2 5000 typ host";
  }

  async answer(offerSdp: string): Promise<string> {
    return offerSdp;
  }

  async acceptAnswer(): Promise<void> {}

  onLocalCandidate(): void {}

  addRemoteCandidate(): void {}

  close(): void {
    this.closed = true;
    this.channel?.close();
  }
}

class FakeProvider implements CarrierProvider {
  readonly peers: FakePeer[] = [];

  async createPeer(): Promise<CarrierPeer> {
    const peer = new FakePeer();
    this.peers.push(peer);
    return peer;
  }

  get live(): FakePeer[] {
    return this.peers.filter((peer) => !peer.closed);
  }
}

const wsTransport = (): RecordTransport => ({
  send: () => {},
  close: () => {},
  get bufferedAmount() {
    return 0;
  },
  onceDrained: (listener) => listener(),
});

/** An in-memory E2E session: the same surface upgradePhoneToWebRtc and the runtime use, with no sockets. */
class FakeSession implements PhoneSession {
  readonly closed: Promise<number>;
  #settle!: (code: number) => void;
  removed = false;
  activeStreams = 0;
  state: "open" | "closed" = "open";
  readonly ready: Promise<void> = Promise.resolve();
  readonly signals: SignalMessage[] = [];
  readonly received: Uint8Array[] = [];
  readonly closeCalls: number[] = [];
  readonly rebound: RecordTransport[] = [];
  #current: RecordTransport = wsTransport();
  #closedWith: number | null = null;
  #signalHandler: ((message: SignalMessage) => void) | null = null;

  constructor() {
    this.closed = new Promise((resolve) => {
      this.#settle = resolve;
    });
  }

  get closedWith(): number | null {
    return this.#closedWith;
  }

  onSignal(handler: ((message: SignalMessage) => void) | null): void {
    this.#signalHandler = handler;
  }

  sendSignal(message: SignalMessage): boolean {
    if (this.state !== "open") return false;
    this.signals.push(message);
    return true;
  }

  rebind(transport: RecordTransport): void {
    if (this.state === "closed") {
      transport.close(1000);
      return;
    }
    this.rebound.push(transport);
    this.#current = transport;
  }

  receive(data: Uint8Array): void {
    this.received.push(data);
  }

  transportClosed(code: number, carrier?: RecordTransport): void {
    if (carrier && carrier !== this.#current) return;
    this.#end(code);
  }

  close(code: number): void {
    this.closeCalls.push(code);
    if (this.state === "closed") return;
    this.#current.close(code);
    for (const transport of this.rebound) transport.close(code);
    this.#end(code);
  }

  deliver(message: SignalMessage): void {
    this.#signalHandler?.(message);
  }

  #end(code: number): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.#closedWith = code;
    this.#settle(code);
  }
}

function gatewayConfig(carrier: boolean): GatewayConfig {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return parseConfig({
    v: 1,
    identityId: "alice",
    deviceId: "dev_alice",
    hostUrl: "ws://127.0.0.1:8810/v1/e2e",
    remoteStatic: b64u(new Uint8Array(spki.subarray(spki.length - 65))),
    psk: b64u(randomBytes(32)),
    carrier,
  });
}

interface Attempt {
  generation: number;
  resolve(session: PhoneSession): void;
  reject(error: unknown): void;
}

function harness(options: { carrier: boolean; load?: CarrierLoader; attemptTimeoutMs?: number }) {
  const clock = new Clock();
  const attempts: Attempt[] = [];
  const statuses: GatewayStatus[] = [];
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const config = gatewayConfig(options.carrier);
  const runtime = new GatewayRuntime({
    dial: ({ generation }) =>
      new Promise<PhoneSession>((resolve, reject) => {
        attempts.push({ generation, resolve, reject });
      }),
    timers: clock,
    random: () => 0.5,
    onStatus: (status) => statuses.push(status),
    carrier: carrierUpgrade(config, (event, fields) => logs.push({ event, fields }), {
      ...(options.load ? { load: options.load } : {}),
      ...(options.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
    }),
  });
  return { clock, attempts, statuses, logs, runtime, identity: identityLabel(config.identityId) };
}

const carrierTrail = (statuses: GatewayStatus[]): CarrierPhase[] => {
  const trail: CarrierPhase[] = [];
  for (const status of statuses) {
    if (trail[trail.length - 1] !== status.carrier) trail.push(status.carrier);
  }
  return trail;
};

async function open(harness: ReturnType<typeof harness>, attempt: number): Promise<FakeSession> {
  const session = new FakeSession();
  harness.attempts[attempt]!.resolve(session);
  await harness.clock.advance(0);
  return session;
}

async function negotiateTo(phase: "switching" | "dc", session: FakeSession, peer: FakePeer): Promise<void> {
  session.deliver({ t: "webrtc.answer", sdp: "v=0 answer" });
  session.deliver({ t: "webrtc.ready" });
  peer.channel!.open();
  await flush();
  if (phase === "dc") {
    session.deliver({ t: "webrtc.switched" });
    await flush();
  }
}

describe("GW-502 gateway carrier upgrade", () => {
  it("never loads or negotiates a carrier when the bundle has carrier off", async () => {
    let loads = 0;
    const provider = new FakeProvider();
    const loader: CarrierLoader = async () => {
      loads += 1;
      return provider;
    };
    const instance = harness({ carrier: false, load: loader });

    instance.runtime.start();
    const first = await open(instance, 0);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("ws");
    expect(loads).toBe(0);
    expect(provider.peers).toHaveLength(0);
    expect(first.signals).toEqual([]);
    expect(first.rebound).toHaveLength(0);

    first.transportClosed(1006);
    await flush();
    expect(instance.runtime.status().state).toBe("backoff");
    await instance.clock.advance(1_000);
    const second = await open(instance, 1);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("ws");
    expect(loads).toBe(0);
    expect(second.signals).toEqual([]);
    expect(carrierTrail(instance.statuses)).toEqual(["ws"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reaches dc from an open session and surfaces every carrier phase", async () => {
    const provider = new FakeProvider();
    const instance = harness({ carrier: true, load: async () => provider });

    instance.runtime.start();
    const session = await open(instance, 0);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("negotiating");
    expect(provider.peers).toHaveLength(1);
    const peer = provider.peers[0]!;
    expect(peer.channel?.label).toBe(CARRIER_LABEL);
    expect(session.signals.map((message) => message.t)).toEqual(["webrtc.offer"]);
    expect(vi.getTimerCount()).toBe(1);

    await negotiateTo("switching", session, peer);
    expect(instance.runtime.status().carrier).toBe("switching");
    expect(session.signals.map((message) => message.t)).toEqual(["webrtc.offer", "webrtc.switch"]);
    expect(session.rebound).toHaveLength(1);

    session.deliver({ t: "webrtc.switched" });
    await flush();
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("dc");
    expect(carrierTrail(instance.statuses)).toEqual(["ws", "negotiating", "switching", "dc"]);
    expect(session.closedWith).toBeNull();
    expect(session.closeCalls).toEqual([]);
    expect(peer.closed).toBe(false);
    expect(provider.live).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the session open on the WebSocket when no WebRTC implementation loads", async () => {
    const instance = harness({
      carrier: true,
      load: async () => {
        throw new Error("no WebRTC here");
      },
    });

    instance.runtime.start();
    const session = await open(instance, 0);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("failed");
    expect(carrierTrail(instance.statuses)).toEqual(["ws", "negotiating", "failed"]);
    expect(session.state).toBe("open");
    expect(session.closeCalls).toEqual([]);
    expect(session.closedWith).toBeNull();
    expect(session.rebound).toHaveLength(0);
    expect(session.signals.map((message) => message.t)).toEqual(["webrtc.cancel"]);
    expect(instance.logs).toEqual([{ event: "carrier_attempt_failed", fields: { identity: instance.identity } }]);
    expect(JSON.stringify(instance.logs)).not.toContain("no WebRTC here");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a computer reject as failed and stays open on the WebSocket", async () => {
    const provider = new FakeProvider();
    const instance = harness({ carrier: true, load: async () => provider });

    instance.runtime.start();
    const session = await open(instance, 0);
    const peer = provider.peers[0]!;
    session.deliver({ t: "webrtc.reject", reason: "unavailable" });
    await flush();

    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("failed");
    expect(session.state).toBe("open");
    expect(session.closeCalls).toEqual([]);
    expect(session.rebound).toHaveLength(0);
    expect(peer.closed).toBe(true);
    expect(peer.channel?.closed).toBe(true);
    expect(provider.live).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails an unanswered negotiation on its own timer without closing the session", async () => {
    const provider = new FakeProvider();
    const instance = harness({ carrier: true, load: async () => provider, attemptTimeoutMs: 5_000 });

    instance.runtime.start();
    const session = await open(instance, 0);
    expect(instance.runtime.status().carrier).toBe("negotiating");
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().carrier).toBe("failed");
    expect(session.state).toBe("open");
    expect(session.closeCalls).toEqual([]);
    expect(session.signals.map((message) => message.t)).toEqual(["webrtc.offer", "webrtc.cancel"]);
    expect(provider.live).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reuses the 1006 reconnect path after a DataChannel drop and cleans up the old carrier first", async () => {
    const provider = new FakeProvider();
    const instance = harness({ carrier: true, load: async () => provider });

    instance.runtime.start();
    const first = await open(instance, 0);
    const firstPeer = provider.peers[0]!;
    await negotiateTo("dc", first, firstPeer);
    expect(instance.runtime.status().carrier).toBe("dc");
    const atDrop = instance.statuses.length;

    firstPeer.channel!.drop();
    await flush();

    expect(first.closedWith).toBe(1006);
    expect(instance.runtime.status().state).toBe("backoff");
    expect(instance.runtime.status().carrier).toBe("ws");
    expect(instance.runtime.status().lastCloseCode).toBe(1006);
    expect(instance.runtime.status().attempt).toBe(1);
    expect(firstPeer.closed).toBe(true);
    expect(firstPeer.channel?.closed).toBe(true);
    expect(provider.live).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(instance.clock.pending).toEqual([1_000]);
    expect(instance.statuses.slice(atDrop).some((status) => status.state === "open")).toBe(false);

    await instance.clock.advance(1_000);
    expect(instance.attempts).toHaveLength(2);
    const second = await open(instance, 1);
    expect(instance.runtime.status().state).toBe("open");
    expect(instance.runtime.status().reconnects).toBe(1);
    expect(instance.runtime.status().carrier).toBe("negotiating");
    expect(provider.peers).toHaveLength(2);
    expect(provider.live).toHaveLength(1);
    expect(provider.peers[0]!.closed).toBe(true);
    expect(provider.peers[1]!.closed).toBe(false);
    expect(second.signals.map((message) => message.t)).toEqual(["webrtc.offer"]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps exactly one live carrier and no stray timers across repeated reconnects", async () => {
    const provider = new FakeProvider();
    const instance = harness({ carrier: true, load: async () => provider });
    const cycles = 5;
    instance.runtime.start();

    for (let cycle = 0; cycle < cycles; cycle += 1) {
      const session = await open(instance, cycle);
      expect(instance.runtime.status().state).toBe("open");
      expect(provider.peers).toHaveLength(cycle + 1);
      expect(provider.live).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);

      const peer = provider.peers[cycle]!;
      await negotiateTo("dc", session, peer);
      expect(instance.runtime.status().carrier).toBe("dc");
      expect(provider.live).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(session.rebound).toHaveLength(1);
      expect(session.signals.filter((message) => message.t === "webrtc.switch")).toHaveLength(1);

      peer.channel!.drop();
      await flush();
      expect(session.closedWith).toBe(1006);
      expect(provider.live).toHaveLength(0);
      expect(instance.runtime.status().state).toBe("backoff");
      expect(vi.getTimerCount()).toBe(0);
      expect(instance.clock.pending).toEqual([1_000 * 2 ** cycle]);
      await instance.clock.advance(1_000 * 2 ** cycle);
    }

    expect(provider.peers).toHaveLength(cycles);
    expect(provider.peers.every((peer) => peer.closed)).toBe(true);
    expect(provider.live).toHaveLength(0);
    expect(instance.runtime.status().state).toBe("connecting");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores carrier phases reported by a session that is no longer current", async () => {
    const clock = new Clock();
    const attempts: Attempt[] = [];
    const reports: Array<(phase: CarrierPhase) => void> = [];
    const runtime = new GatewayRuntime({
      dial: ({ generation }) =>
        new Promise<PhoneSession>((resolve, reject) => {
          attempts.push({ generation, resolve, reject });
        }),
      timers: clock,
      random: () => 0.5,
      carrier: (_session, report) => reports.push(report),
    });

    runtime.start();
    const first = new FakeSession();
    attempts[0]!.resolve(first);
    await clock.advance(0);
    reports[0]!("dc");
    expect(runtime.status().carrier).toBe("dc");

    first.transportClosed(1006);
    await flush();
    await clock.advance(1_000);
    const second = new FakeSession();
    attempts[1]!.resolve(second);
    await clock.advance(0);
    reports[1]!("negotiating");
    reports[0]!("dc");
    expect(runtime.status().state).toBe("open");
    expect(runtime.status().carrier).toBe("negotiating");
  });

  it("keeps the session open when the carrier hook throws synchronously", async () => {
    const clock = new Clock();
    const attempts: Attempt[] = [];
    const runtime = new GatewayRuntime({
      dial: ({ generation }) =>
        new Promise<PhoneSession>((resolve, reject) => {
          attempts.push({ generation, resolve, reject });
        }),
      timers: clock,
      random: () => 0.5,
      carrier: () => {
        throw new Error("carrier boom");
      },
    });

    runtime.start();
    attempts[0]!.resolve(new FakeSession());
    await clock.advance(0);
    expect(runtime.status().state).toBe("open");
    expect(runtime.status().carrier).toBe("ws");
  });
});
