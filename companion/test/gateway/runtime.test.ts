import { describe, expect, it } from "vitest";

import { CLOSE } from "../../src/e2e/noise.ts";
import {
  backoffDelay,
  DEFAULT_BACKOFF,
  GatewayRuntime,
  type Dial,
  type GatewayTimers,
  type PhoneSession,
} from "../../src/gateway/runtime.ts";
import { renderMetrics, shortLabel, type GatewayStatus } from "../../src/gateway/status.ts";
import { parseConfig } from "../../src/gateway/config.ts";
import { b64u } from "../../src/e2e/credentials.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

/** Timers the test drives by hand: nothing here depends on wall-clock time. */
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

  /** Milliseconds until each pending timer fires, soonest first. */
  get pending(): number[] {
    return [...this.#timers.values()].map((timer) => timer.at - this.#now).sort((a, b) => a - b);
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    await flush();
    for (;;) {
      const due = [...this.#timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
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

class FakeSession implements PhoneSession {
  readonly closed: Promise<number>;
  #settle!: (code: number) => void;
  removed = false;
  activeStreams = 0;
  readonly closeCalls: number[] = [];

  constructor() {
    this.closed = new Promise((resolve) => {
      this.#settle = resolve;
    });
  }

  close(code: number): void {
    this.closeCalls.push(code);
    this.#settle(code);
  }

  /** What the transport does when the host or the network ends the session. */
  remoteClose(code: number): void {
    this.#settle(code);
  }
}

interface Attempt {
  generation: number;
  resolve(session: PhoneSession): void;
  reject(error: unknown): void;
}

function harness(options: { random?: () => number; policy?: Partial<typeof DEFAULT_BACKOFF> } = {}) {
  const clock = new Clock();
  const attempts: Attempt[] = [];
  const dial: Dial = ({ generation }) =>
    new Promise<PhoneSession>((resolve, reject) => {
      attempts.push({ generation, resolve, reject });
    });
  const statuses: GatewayStatus[] = [];
  const runtime = new GatewayRuntime({
    dial,
    timers: clock,
    random: options.random ?? (() => 0.5),
    backoff: options.policy,
    onStatus: (status) => statuses.push(status),
  });
  return { clock, attempts, statuses, runtime };
}

const fakeConfig = () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return parseConfig({
    v: 1,
    identityId: "alice",
    deviceId: "dev_alice",
    hostUrl: "ws://127.0.0.1:8810/v1/e2e",
    remoteStatic: b64u(new Uint8Array(spki.subarray(spki.length - 65))),
    psk: b64u(randomBytes(32)),
  });
};

describe("gateway runtime", () => {
  it("reports open only once the session is ready", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    expect(runtime.status().state).toBe("connecting");
    expect(attempts).toHaveLength(1);

    const session = new FakeSession();
    attempts[0].resolve(session);
    await clock.advance(0);
    expect(runtime.status().state).toBe("open");
    expect(runtime.status().generation).toBe(1);
    expect(runtime.status().openedAt).toBe(0);
    expect(runtime.status().reconnects).toBe(0);
    expect(runtime.retired).toBe(false);
  });

  it("dials once at a time and keeps a single retry timer", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    runtime.start();
    expect(attempts).toHaveLength(1);

    attempts[0].reject({ name: "SessionClosed", code: CLOSE.protocol });
    await clock.advance(0);
    expect(runtime.status().state).toBe("backoff");
    expect(runtime.status().attempt).toBe(1);
    expect(clock.pending).toEqual([1_000]);

    await clock.advance(1_000);
    expect(attempts).toHaveLength(2);
    expect(runtime.status().state).toBe("connecting");
  });

  it("waits 1s, 2s, 4s … between failed attempts", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    const waits: number[] = [];
    for (let failure = 0; failure < 4; failure += 1) {
      attempts[failure].reject({ name: "SessionClosed", code: CLOSE.protocol });
      await flush();
      waits.push(clock.pending[0]);
      await clock.advance(clock.pending[0]);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(runtime.status().attempt).toBe(4);
  });

  it("treats 4001 as final: the bundle is dead", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    attempts[0].reject({ name: "SessionClosed", code: CLOSE.rejected });
    await clock.advance(0);
    expect(runtime.status().state).toBe("stopped");
    expect(runtime.retired).toBe(true);
    expect(clock.pending).toEqual([]);

    await clock.advance(10 * 60_000);
    expect(attempts).toHaveLength(1);
  });

  it("stops when the host removes the device inside an open session", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    const session = new FakeSession();
    attempts[0].resolve(session);
    await clock.advance(0);

    session.removed = true;
    session.remoteClose(CLOSE.rejected);
    await clock.advance(0);
    expect(runtime.status().state).toBe("stopped");
    expect(runtime.status().lastCloseCode).toBe(CLOSE.rejected);
    expect(clock.pending).toEqual([]);
  });

  it("backs off after a 4000 or a plain network close", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    const session = new FakeSession();
    attempts[0].resolve(session);
    await clock.advance(0);

    session.remoteClose(CLOSE.protocol);
    await clock.advance(0);
    expect(runtime.status().state).toBe("backoff");
    expect(runtime.status().attempt).toBe(1);

    await clock.advance(1_000);
    const second = new FakeSession();
    attempts[1].resolve(second);
    await clock.advance(0);
    expect(runtime.status().state).toBe("open");
    expect(runtime.status().reconnects).toBe(1);

    // A WebSocket close with no code arrives as 1006 and is a retry, not a removal.
    second.remoteClose(1006);
    await clock.advance(0);
    expect(runtime.status().state).toBe("backoff");
    expect(runtime.status().lastCloseCode).toBe(1006);
  });

  it("forgets past failures once a session has been open for 30 seconds", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    attempts[0].reject({ name: "SessionClosed", code: CLOSE.protocol });
    await clock.advance(0);
    await clock.advance(1_000);

    const session = new FakeSession();
    attempts[1].resolve(session);
    await clock.advance(0);
    expect(runtime.status().attempt).toBe(1);

    await clock.advance(29_000);
    expect(runtime.status().attempt).toBe(1);
    await clock.advance(1_000);
    expect(runtime.status().attempt).toBe(0);
  });

  it("closes a session that arrives after stop() and stays stopped", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    runtime.stop();
    const late = new FakeSession();
    attempts[0].resolve(late);
    await clock.advance(0);
    expect(late.closeCalls).toEqual([CLOSE.normal]);
    expect(runtime.status().state).toBe("stopped");
    expect(runtime.retired).toBe(true);
  });

  it("does not dial after stop() during backoff", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    attempts[0].reject({ name: "SessionClosed", code: CLOSE.protocol });
    await clock.advance(0);
    runtime.stop();
    await clock.advance(120_000);
    expect(attempts).toHaveLength(1);
    expect(clock.pending).toEqual([]);
  });

  it("carries the carrier phase without touching the session", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    const session = new FakeSession();
    attempts[0].resolve(session);
    await clock.advance(0);

    runtime.setCarrier("dc");
    expect(runtime.status().carrier).toBe("dc");
    expect(runtime.status().state).toBe("open");
    session.remoteClose(CLOSE.protocol);
    await clock.advance(0);
    expect(runtime.status().carrier).toBe("ws");
  });

  it("counts streams from the live session only", async () => {
    const { runtime, attempts, clock } = harness();
    runtime.start();
    const session = new FakeSession();
    attempts[0].resolve(session);
    await clock.advance(0);
    session.activeStreams = 3;
    expect(runtime.status().streams).toBe(3);
    session.remoteClose(CLOSE.protocol);
    await clock.advance(0);
    expect(runtime.status().streams).toBe(0);
  });
});

describe("backoff policy", () => {
  it("doubles to the cap", () => {
    const random = () => 0.5;
    expect([1, 2, 3, 4, 6, 7, 8].map((attempt) => backoffDelay(attempt, DEFAULT_BACKOFF, random))).toEqual([
      1_000, 2_000, 4_000, 8_000, 32_000, 60_000, 60_000,
    ]);
  });

  it("stays inside ±20%", () => {
    const low = backoffDelay(3, DEFAULT_BACKOFF, () => 0);
    const high = backoffDelay(3, DEFAULT_BACKOFF, () => 1);
    expect(low).toBe(3_200);
    expect(high).toBe(4_800);
  });
});

describe("gateway metrics", () => {
  const config = fakeConfig();

  it("renders state without any secret", () => {
    const text = renderMetrics({
      config,
      status: {
        state: "open",
        generation: 2,
        attempt: 0,
        carrier: "dc",
        lastCloseCode: null,
        openedAt: 1_000,
        reconnects: 1,
        streams: 4,
        since: 1_000,
        lastFailure: null,
      },
      now: 61_000,
      sessionAgeMs: 60_000,
      restartCount: 2,
    });
    expect(text).toContain('omb_gateway_session_up{identity="');
    expect(text).toContain("} 1");
    expect(text).toContain('carrier="dc"');
    expect(text).toContain('omb_gateway_session_age_seconds{identity="');
    expect(text).toContain("60.000");
    expect(text).not.toContain(b64u(config.secrets.psk));
    expect(text).not.toContain(b64u(config.secrets.remoteStatic));
    expect(text).not.toContain("alice");
    expect(text).toContain(shortLabel("alice"));
  });

  it("labels two identities differently and does not reveal either", () => {
    expect(shortLabel("alice")).not.toBe(shortLabel("bob"));
    expect(shortLabel("alice")).toHaveLength(8);
  });
});
