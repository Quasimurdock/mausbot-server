import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DeviceRegistry } from "../../src/devices.ts";
import { b64u, credentialHash, ed25519PrivateKey, ed25519RawPublicKey, keyId, psk } from "../../src/e2e/credentials.ts";
import { signGatewayFenceDeclaration, type GatewayDeclaration } from "../../src/e2e/fencing.ts";
import { generateKeyPair, TRANSPORT_DIRECT, type KeyPair } from "../../src/e2e/noise.ts";
import { E2ERegistry } from "../../src/e2e/registry.ts";
import { E2ESession, SessionClosed, type RecordTransport } from "../../src/e2e/session.ts";
import { DATA_DIR } from "../../src/state.ts";

const controlPlaneKey = ed25519PrivateKey(randomBytes(32));
const otherControlPlaneKey = ed25519PrivateKey(randomBytes(32));
const SANDBOX_ID = "omb-gw-0123456789ab";

class Wire implements RecordTransport {
  #remote: { receive(message: Uint8Array, binary: boolean): void; transportClosed(code: number): void } | null = null;
  #closed: number | null = null;
  #settle: (code: number) => void = () => {};
  readonly closed: Promise<number>;
  bufferedAmount = 0;
  /** Simulates a partition: records in either direction are dropped while set. */
  partitioned = false;
  readonly #log: string[] | undefined;
  readonly #name: string;

  constructor(log?: string[], name = "wire") {
    this.#log = log;
    this.#name = name;
    this.closed = new Promise<number>((resolve) => {
      this.#settle = resolve;
    });
  }

  attach(remote: { receive(message: Uint8Array, binary: boolean): void; transportClosed(code: number): void }): void {
    this.#remote = remote;
  }

  send(message: Uint8Array): void {
    if (this.partitioned) return;
    this.#log?.push(`${this.#name}:send`);
    const remote = this.#remote;
    if (!remote || this.#closed !== null) return;
    queueMicrotask(() => {
      if (!this.partitioned) remote.receive(message, true);
    });
  }

  close(code: number): void {
    if (this.#closed !== null) return;
    this.#closed = code;
    this.#log?.push(`${this.#name}:close:${code}`);
    const remote = this.#remote;
    queueMicrotask(() => remote?.transportClosed(code));
    this.#settle(code);
  }

  onceDrained(listener: () => void): void {
    listener();
  }
}

interface DialedGateway {
  readonly session: E2ESession<never>;
  readonly hostWire: Wire;
  readonly ready: Promise<E2ESession<never>>;
}

function dialGateway(
  e2e: E2ERegistry,
  key: KeyPair,
  token: string,
  options: { gw?: GatewayDeclaration; app?: string; trace?: { log: string[]; name: string } } = {},
): DialedGateway {
  const name = options.trace?.name ?? "session";
  const hostWire = new Wire(options.trace?.log, `${name}:host`);
  const phoneWire = new Wire(options.trace?.log, `${name}:phone`);
  const hostSession = e2e.accept(hostWire, TRANSPORT_DIRECT, "wifi", () => Promise.reject(new Error("not used")));
  if (!hostSession) throw new Error("the host refused the socket before the handshake");
  phoneWire.attach(hostSession);
  const session = E2ESession.phone({
    transport: phoneWire,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic: key.publicKey,
    psk: psk(credentialHash(token), keyId(key.publicKey)),
    app: options.app ?? "web-gateway/0.1.0",
    ...(options.gw ? { gw: options.gw } : {}),
  });
  hostWire.attach(session);
  return { session, hostWire, ready: session.ready.then(() => session) };
}

function startHost(devices: DeviceRegistry): { e2e: E2ERegistry; key: KeyPair } {
  const key = generateKeyPair();
  const e2e = new E2ERegistry(devices);
  e2e.setKey(key);
  e2e.setGatewayFencing({ trustedKeys: [ed25519RawPublicKey(controlPlaneKey)] });
  return { e2e, key };
}

function pairDevice(devices: DeviceRegistry, options: { gateway: boolean; name?: string }): { id: string; token: string } {
  const { code } = devices.openPairing();
  const paired = devices.redeem(code, options.name ?? "Chrome on the laptop");
  if ("error" in paired) throw new Error(paired.error);
  devices.closePairing();
  if (options.gateway && !devices.bindGateway(paired.device.id, SANDBOX_ID)) throw new Error("could not bind the gateway");
  return { id: paired.device.id, token: paired.token };
}

const grant = (deviceId: string, epoch: number, signingKey = controlPlaneKey, sandboxId = SANDBOX_ID): GatewayDeclaration =>
  signGatewayFenceDeclaration({ deviceId, sandboxId, epoch }, signingKey);

const highWater = (devices: DeviceRegistry, deviceId: string): number | undefined =>
  devices.records().find((candidate) => candidate.id === deviceId)?.gateway?.highWaterEpoch;

describe("GW-604 host-side epoch fencing", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("old-client compatibility: a client with no gw field connects unchanged", async () => {
    const devices = new DeviceRegistry();
    const phone = pairDevice(devices, { gateway: false });
    const { e2e, key } = startHost(devices);

    const session = await dialGateway(e2e, key, phone.token, { app: "ios/2.4" }).ready;
    expect(session.state).toBe("open");
    expect(e2e.routes()).toEqual({ [phone.id]: "wifi" });
    const record = devices.records().find((candidate) => candidate.id === phone.id)!;
    expect(record.e2eAt).toEqual(expect.any(Number));
    expect(record.lastPlatform).toBe("ios");
    expect(record.gateway).toBeUndefined();
    session.shutdown();

    // Reporting the web-gateway app is not the host flag: the device stays unfenced and a stray gw is ignored.
    const webLooking = pairDevice(devices, { gateway: false, name: "Not flagged" });
    const ignored = await dialGateway(e2e, key, webLooking.token, {
      app: "web-gateway/0.1.0",
      gw: { e: 99, s: b64u(Buffer.alloc(64)) },
    }).ready;
    expect(ignored.state).toBe("open");
    expect(devices.records().find((candidate) => candidate.id === webLooking.id)?.gateway).toBeUndefined();
    ignored.shutdown();
  });

  it("rejects a lower epoch than the persisted high-water mark", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const { e2e, key } = startHost(devices);

    const first = await dialGateway(e2e, key, device.token, { gw: grant(device.id, 2) }).ready;
    expect(first.state).toBe("open");
    expect(highWater(devices, device.id)).toBe(2);

    await expect(dialGateway(e2e, key, device.token, { gw: grant(device.id, 1) }).ready).rejects.toEqual(new SessionClosed(4001));
    expect(highWater(devices, device.id)).toBe(2);
    expect(first.state).toBe("open");
    expect(e2e.routes()).toEqual({ [device.id]: "wifi" });
    first.shutdown();
  });

  it("rejects the same epoch as the persisted high-water mark", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const { e2e, key } = startHost(devices);
    const declaration = grant(device.id, 1);

    const first = await dialGateway(e2e, key, device.token, { gw: declaration }).ready;
    expect(first.state).toBe("open");
    expect(highWater(devices, device.id)).toBe(1);

    await expect(dialGateway(e2e, key, device.token, { gw: declaration }).ready).rejects.toEqual(new SessionClosed(4001));
    expect(highWater(devices, device.id)).toBe(1);
    expect(first.state).toBe("open");
    first.shutdown();
  });

  it("accepts a higher epoch, closes the existing live session first and opens the new one", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const { e2e, key } = startHost(devices);
    const log: string[] = [];

    const first = await dialGateway(e2e, key, device.token, { gw: grant(device.id, 1), trace: { log, name: "first" } }).ready;
    expect(first.state).toBe("open");

    const second = await dialGateway(e2e, key, device.token, { gw: grant(device.id, 2), trace: { log, name: "second" } }).ready;
    expect(second.state).toBe("open");
    expect(await first.closed).toBe(1000);
    expect(first.state).toBe("closed");
    expect(highWater(devices, device.id)).toBe(2);
    expect(e2e.routes()).toEqual({ [device.id]: "wifi" });

    const closedAt = log.indexOf("first:host:close:1000");
    const acceptedAt = log.indexOf("second:host:send");
    expect(closedAt).toBeGreaterThanOrEqual(0);
    expect(acceptedAt).toBeGreaterThan(closedAt);
    second.shutdown();
    await second.closed;
  });

  it("keeps the persisted high-water mark across a host restart", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const firstHost = startHost(devices);

    const session = await dialGateway(firstHost.e2e, firstHost.key, device.token, { gw: grant(device.id, 3) }).ready;
    expect(session.state).toBe("open");
    session.shutdown();

    const restartedDevices = new DeviceRegistry();
    expect(restartedDevices.records().find((candidate) => candidate.id === device.id)?.gateway).toEqual({
      sandboxId: SANDBOX_ID,
      highWaterEpoch: 3,
    });
    const restarted = startHost(restartedDevices);
    await expect(dialGateway(restarted.e2e, restarted.key, device.token, { gw: grant(device.id, 2) }).ready).rejects.toEqual(
      new SessionClosed(4001),
    );
    await expect(dialGateway(restarted.e2e, restarted.key, device.token, { gw: grant(device.id, 3) }).ready).rejects.toEqual(
      new SessionClosed(4001),
    );
    const next = await dialGateway(restarted.e2e, restarted.key, device.token, { gw: grant(device.id, 4) }).ready;
    expect(next.state).toBe("open");
    expect(highWater(restartedDevices, device.id)).toBe(4);
    next.shutdown();
  });

  it("rejects a web gateway with no gw, a forged signature, a wrong key, device, sandbox or epoch", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const { e2e, key } = startHost(devices);

    await expect(dialGateway(e2e, key, device.token).ready).rejects.toEqual(new SessionClosed(4001));
    const valid = grant(device.id, 2);
    const forged: GatewayDeclaration[] = [
      grant(device.id, 2, otherControlPlaneKey),
      grant("00000000-0000-4000-8000-000000000000", 2),
      grant(device.id, 2, controlPlaneKey, "omb-gw-ffffffffffff"),
      { e: 3, s: valid.s },
    ];
    for (const declaration of forged) {
      await expect(dialGateway(e2e, key, device.token, { gw: declaration }).ready).rejects.toEqual(new SessionClosed(4001));
    }
    expect(highWater(devices, device.id)).toBe(0);

    // A host with no trusted key refuses a flagged gateway (fail closed).
    e2e.setGatewayFencing(null);
    await expect(dialGateway(e2e, key, device.token, { gw: valid }).ready).rejects.toEqual(new SessionClosed(4001));
    e2e.setGatewayFencing({ trustedKeys: [ed25519RawPublicKey(controlPlaneKey)] });
    const accepted = await dialGateway(e2e, key, device.token, { gw: valid }).ready;
    expect(accepted.state).toBe("open");
    expect(highWater(devices, device.id)).toBe(2);
    accepted.shutdown();
  });

  it("two fake gateways: after a simulated partition only the newer epoch stays active", async () => {
    const devices = new DeviceRegistry();
    const device = pairDevice(devices, { gateway: true });
    const { e2e, key } = startHost(devices);
    const log: string[] = [];

    const gatewayA = dialGateway(e2e, key, device.token, { gw: grant(device.id, 1), trace: { log, name: "a1" } });
    const a1 = await gatewayA.ready;
    expect(a1.state).toBe("open");
    expect(e2e.routes()).toEqual({ [device.id]: "wifi" });

    // Partition A's link; the host still sees a1 as live while A reconnects on a fresh socket with its stale epoch.
    gatewayA.hostWire.partitioned = true;
    await expect(dialGateway(e2e, key, device.token, { gw: grant(device.id, 1) }).ready).rejects.toEqual(new SessionClosed(4001));
    expect(e2e.routes()).toEqual({ [device.id]: "wifi" });
    expect(a1.state).toBe("open");

    // The control plane moves ownership to gateway B at epoch 2.
    const gatewayB = dialGateway(e2e, key, device.token, { gw: grant(device.id, 2), trace: { log, name: "b" } });
    const b = await gatewayB.ready;
    expect(b.state).toBe("open");
    expect(await a1.closed).toBe(1000);
    expect(a1.state).toBe("closed");
    expect(log.indexOf("a1:host:close:1000")).toBeLessThan(log.indexOf("b:host:send"));

    // A's partition heals; neither its old epoch nor B's epoch can open another active session.
    gatewayA.hostWire.partitioned = false;
    await expect(dialGateway(e2e, key, device.token, { gw: grant(device.id, 1) }).ready).rejects.toEqual(new SessionClosed(4001));
    await expect(dialGateway(e2e, key, device.token, { gw: grant(device.id, 2) }).ready).rejects.toEqual(new SessionClosed(4001));
    expect(b.state).toBe("open");
    expect(e2e.routes()).toEqual({ [device.id]: "wifi" });
    expect(highWater(devices, device.id)).toBe(2);
    b.shutdown();
  });
});
