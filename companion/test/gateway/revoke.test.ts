import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DeviceRegistry } from "../../src/devices.ts";
import { credentialHash, keyId, psk } from "../../src/e2e/credentials.ts";
import { generateKeyPair, TRANSPORT_DIRECT, type KeyPair } from "../../src/e2e/noise.ts";
import { E2ERegistry } from "../../src/e2e/registry.ts";
import { E2ESession, SessionClosed, type RecordTransport } from "../../src/e2e/session.ts";
import {
  provisionDevice,
  revokeProvisionedDevice as revokeFromProvision,
  rotateProvisionedDevice as rotateFromProvision,
  runProvisionCli,
  type DeviceAuditEvent,
} from "../../src/gateway/provision.ts";
import { revokeProvisionedDevice, rotateProvisionedDevice } from "../../src/gateway/revoke.ts";
import { DATA_DIR } from "../../src/state.ts";

const scratch = (): string => join(mkdtempSync(join(tmpdir(), "omb-revoke-")), "devices.json");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")).devices as Array<Record<string, unknown>>;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const provision = (file: string, name: string) => {
  const outcome = provisionDevice({ name, file });
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.device;
};

describe("the revoke entry point", () => {
  it("exposes the same functions as provisioning.ts", () => {
    expect(revokeProvisionedDevice).toBe(revokeFromProvision);
    expect(rotateProvisionedDevice).toBe(rotateFromProvision);
  });
});

describe("revokeProvisionedDevice", () => {
  it("removes one device by id and leaves every other record exactly as stored", () => {
    const file = scratch();
    const alice = provision(file, "Alice's laptop");
    const bob = provision(file, "Bob's laptop");
    const withExtra = JSON.parse(readFileSync(file, "utf8"));
    withExtra.devices[1].handEdited = { kept: true };
    writeFileSync(file, JSON.stringify(withExtra, null, 2));
    const bobBefore = read(file)[1];

    const events: DeviceAuditEvent[] = [];
    const outcome = revokeProvisionedDevice({
      id: alice.id,
      file,
      now: 1_700_000_100_000,
      audit: (event) => events.push(event),
    });
    if (!outcome.ok) throw new Error(outcome.error);

    expect(outcome.device).toMatchObject({ id: alice.id, name: "Alice's laptop" });
    expect(outcome.device).not.toHaveProperty("tokenHash");
    expect(read(file)).toEqual([bobBefore]);
    expect(events).toEqual([
      { event: "gateway.device.revoked", at: 1_700_000_100_000, deviceId: alice.id, name: "Alice's laptop" },
    ]);
    expect(outcome.audit).toEqual(events[0]);

    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(alice.token);
    expect(text).not.toContain(bob.token);
    expect(JSON.stringify(events)).not.toMatch(/token|psk|omb_/i);
  });

  it("finds a device by the name the list shows and refuses an ambiguous name", () => {
    const file = scratch();
    const one = provision(file, "Chrome on the laptop");
    const byName = revokeProvisionedDevice({ name: "Chrome on the laptop", file });
    if (!byName.ok) throw new Error(byName.error);
    expect(byName.device.id).toBe(one.id);
    expect(read(file)).toEqual([]);

    const first = provision(file, "Chrome");
    const second = provision(file, "Chrome");
    const before = readFileSync(file, "utf8");
    const ambiguous = revokeProvisionedDevice({ name: "Chrome", file });
    expect(ambiguous).toMatchObject({ ok: false, reason: "ambiguous" });
    if (!ambiguous.ok) {
      expect(ambiguous.error).toContain("2 devices");
      expect(ambiguous.error).toContain(first.id);
      expect(ambiguous.error).toContain(second.id);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("matches a name after the same cleaning the registry applies", () => {
    const file = scratch();
    const cleaned = provision(file, "Chrome\u0007");
    const outcome = revokeProvisionedDevice({ name: "  Chrome  ", file });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.device.id).toBe(cleaned.id);
    expect(read(file)).toEqual([]);
  });

  it("reports a missing device without writing and never creates a missing file", () => {
    const file = scratch();
    provision(file, "Kept");
    const before = readFileSync(file, "utf8");
    const missing = revokeProvisionedDevice({ id: "no-such-id", file });
    expect(missing).toMatchObject({ ok: false, reason: "not_found" });
    if (!missing.ok) expect(missing.error).toContain("no-such-id");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(revokeProvisionedDevice({ name: "Nobody", file })).toMatchObject({ ok: false, reason: "not_found" });

    const absent = scratch();
    expect(revokeProvisionedDevice({ id: "no-such-id", file: absent })).toMatchObject({ ok: false, reason: "not_found" });
    expect(() => readFileSync(absent)).toThrow();
  });

  it("refuses an unreadable file, writes nothing and does not audit", () => {
    const file = scratch();
    let audited = 0;
    for (const contents of ["{\"devices\": ", "null", "{\"devices\":\"none\"}"]) {
      writeFileSync(file, contents);
      const outcome = revokeProvisionedDevice({ id: "x", file, audit: () => (audited += 1) });
      expect(outcome).toMatchObject({ ok: false, reason: "unreadable" });
      if (!outcome.ok) expect(outcome.error).toContain("nothing was written");
      expect(readFileSync(file, "utf8")).toBe(contents);
    }
    expect(audited).toBe(0);
  });

  it("rejects a request with neither, both or an empty target", () => {
    const file = scratch();
    expect(revokeProvisionedDevice({ file })).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(revokeProvisionedDevice({ id: "a", name: "b", file })).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(revokeProvisionedDevice({ id: "", file })).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(revokeProvisionedDevice({ name: "   ", file })).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(() => readFileSync(file)).toThrow();
  });
});

describe("rotateProvisionedDevice", () => {
  it("reissues the same device id with a new token, keeps one record, and stores only the new hash", () => {
    const file = scratch();
    const alice = provision(file, "Alice");
    provision(file, "Bob");
    const before = read(file);
    const events: DeviceAuditEvent[] = [];
    const outcome = rotateProvisionedDevice({
      id: alice.id,
      file,
      now: 1_700_000_300_000,
      audit: (event) => events.push(event),
    });
    if (!outcome.ok) throw new Error(outcome.error);

    expect(outcome.device.id).toBe(alice.id);
    expect(outcome.device.name).toBe("Alice");
    expect(outcome.device.token).not.toBe(alice.token);
    expect(outcome.device.token.startsWith("omb_")).toBe(true);

    const after = read(file);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual({ ...before[0], tokenHash: sha256(outcome.device.token) });
    expect(after[0].tokenHash).not.toBe(before[0].tokenHash);
    expect(after[1]).toEqual(before[1]);

    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(outcome.device.token);
    expect(text).not.toContain(alice.token);
    expect(events).toEqual([
      { event: "gateway.device.rotated", at: 1_700_000_300_000, deviceId: alice.id, name: "Alice" },
    ]);
    expect(outcome.audit).toEqual(events[0]);
    expect(JSON.stringify(events)).not.toMatch(/token|psk|omb_/i);
    expect(JSON.stringify(outcome)).not.toContain(alice.token);
  });

  it("reports a missing device, an unreadable file and a bad request without writing", () => {
    const file = scratch();
    const alice = provision(file, "Alice");
    const before = readFileSync(file, "utf8");
    expect(rotateProvisionedDevice({ id: "missing", file })).toMatchObject({ ok: false, reason: "not_found" });
    expect(rotateProvisionedDevice({ id: "", file })).toMatchObject({ ok: false, reason: "invalid_request" });
    expect(readFileSync(file, "utf8")).toBe(before);
    writeFileSync(file, "{ not json");
    expect(rotateProvisionedDevice({ id: alice.id, file })).toMatchObject({ ok: false, reason: "unreadable" });
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("carries a hand-written record's unknown fields through a rotation and a revocation", () => {
    const file = scratch();
    const phone = { id: "phone-1", tokenHash: "a".repeat(64), name: "Old phone", legacy: ["kept"], cloudDesktopAccess: true };
    writeFileSync(file, JSON.stringify({ devices: [phone, { id: "gw-1", tokenHash: "b".repeat(64), note: "x" }] }));

    const rotated = rotateProvisionedDevice({ id: "gw-1", file });
    if (!rotated.ok) throw new Error(rotated.error);
    expect(rotated.device.name).toBe("Companion");
    let devices = read(file);
    expect(devices[0]).toEqual(phone);
    expect(devices[1]).toEqual({ id: "gw-1", tokenHash: sha256(rotated.device.token), note: "x" });

    const revoked = revokeProvisionedDevice({ name: "Companion", file });
    if (!revoked.ok) throw new Error(revoked.error);
    expect(revoked.device.id).toBe("gw-1");
    devices = read(file);
    expect(devices).toEqual([phone]);
  });
});

describe("a rotated device in the sidecar's registry", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("makes the previous token fail authentication immediately while the new one and the other device work", () => {
    const file = join(DATA_DIR, "devices.json");
    const alice = provision(file, "Alice");
    const bob = provision(file, "Bob");
    const outcome = rotateProvisionedDevice({ id: alice.id, file });
    if (!outcome.ok) throw new Error(outcome.error);

    const registry = new DeviceRegistry();
    expect(registry.count()).toBe(2);
    expect(registry.authenticate(alice.token)).toBeNull();
    expect(registry.authenticate(outcome.device.token)?.id).toBe(alice.id);
    expect(registry.authenticate(bob.token)?.id).toBe(bob.id);
  });

  it("accepts only the new credential in the E2E handshake, and still admits the other device", async () => {
    const file = join(DATA_DIR, "devices.json");
    const alice = provision(file, "Alice");
    const bob = provision(file, "Bob");
    const rotated = rotateProvisionedDevice({ id: alice.id, file });
    if (!rotated.ok) throw new Error(rotated.error);

    const key = generateKeyPair();
    const e2e = new E2ERegistry(new DeviceRegistry());
    e2e.setKey(key);
    await expect(openSession(e2e, key, alice.token)).rejects.toEqual(new SessionClosed(4001));
    const fresh = await openSession(e2e, key, rotated.device.token);
    expect(fresh.state).toBe("open");
    const other = await openSession(e2e, key, bob.token);
    expect(other.state).toBe("open");
    fresh.shutdown();
    other.shutdown();
  });
});

class Wire implements RecordTransport {
  #remote: { receive(message: Uint8Array, binary: boolean): void; transportClosed(code: number): void } | null = null;
  #closed: number | null = null;
  #settle: (code: number) => void = () => {};
  readonly closed: Promise<number>;
  bufferedAmount = 0;

  constructor() {
    this.closed = new Promise<number>((resolve) => {
      this.#settle = resolve;
    });
  }

  attach(remote: { receive(message: Uint8Array, binary: boolean): void; transportClosed(code: number): void }): void {
    this.#remote = remote;
  }

  send(message: Uint8Array): void {
    const remote = this.#remote;
    if (!remote || this.#closed !== null) return;
    // A closed socket still delivers what was queued before the close, as a WebSocket does.
    queueMicrotask(() => remote.receive(message, true));
  }

  close(code: number): void {
    if (this.#closed !== null) return;
    this.#closed = code;
    const remote = this.#remote;
    queueMicrotask(() => remote?.transportClosed(code));
    this.#settle(code);
  }

  onceDrained(listener: () => void): void {
    listener();
  }
}

function openSession(e2e: E2ERegistry, key: KeyPair, token: string): Promise<E2ESession<never>> {
  const hostWire = new Wire();
  const phoneWire = new Wire();
  const hostSession = e2e.accept(hostWire, TRANSPORT_DIRECT, "wifi", () => Promise.reject(new Error("not used")));
  if (!hostSession) throw new Error("the host refused the socket before the handshake");
  phoneWire.attach(hostSession);
  const phone = E2ESession.phone({
    transport: phoneWire,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic: key.publicKey,
    psk: psk(credentialHash(token), keyId(key.publicKey)),
    app: "web-gateway/0.1.0",
  });
  hostWire.attach(phone);
  return phone.ready.then(() => phone);
}

describe("a revoked device's live session", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("closes with 4001 when the host removes the device, leaving the other device's session open", async () => {
    const file = join(DATA_DIR, "devices.json");
    const alice = provision(file, "Alice's laptop");
    const bob = provision(file, "Bob's laptop");
    const devices = new DeviceRegistry();
    const key = generateKeyPair();
    const e2e = new E2ERegistry(devices);
    e2e.setKey(key);

    const aliceSession = await openSession(e2e, key, alice.token);
    const bobSession = await openSession(e2e, key, bob.token);
    expect(e2e.routes()).toEqual({ [alice.id]: "wifi", [bob.id]: "wifi" });

    devices.revoke(alice.id);
    e2e.closeDevice(alice.id);

    expect(await aliceSession.closed).toBe(4001);
    expect(aliceSession.removed).toBe(true);
    expect(bobSession.state).toBe("open");
    expect(e2e.routes()).toEqual({ [bob.id]: "wifi" });
    expect(devices.authenticate(alice.token)).toBeNull();

    await expect(openSession(e2e, key, alice.token)).rejects.toEqual(new SessionClosed(4001));
    const bobAgain = await openSession(e2e, key, bob.token);
    expect(bobAgain.state).toBe("open");

    bobAgain.shutdown();
    bobSession.shutdown();
  });

  it("is refused with 4001 by the next host after revokeProvisionedDevice, while the other device connects", async () => {
    const file = join(DATA_DIR, "devices.json");
    const alice = provision(file, "Alice's laptop");
    const bob = provision(file, "Bob's laptop");
    const key = generateKeyPair();

    const before = new E2ERegistry(new DeviceRegistry());
    before.setKey(key);
    const live = await openSession(before, key, alice.token);
    expect(live.state).toBe("open");
    live.shutdown();

    const revoked = revokeProvisionedDevice({ id: alice.id, file });
    expect(revoked.ok).toBe(true);

    const after = new E2ERegistry(new DeviceRegistry());
    after.setKey(key);
    await expect(openSession(after, key, alice.token)).rejects.toEqual(new SessionClosed(4001));
    const bobSession = await openSession(after, key, bob.token);
    expect(bobSession.state).toBe("open");
    bobSession.shutdown();
  });
});

describe("the provisioning CLI's revoke and rotate", () => {
  it("prints the audit event on stderr without a secret and only the result JSON on stdout", () => {
    const file = scratch();
    const minted = provision(file, "Chrome");
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };

    expect(runProvisionCli(["rotate", "--id", minted.id, "--file", file], io)).toBe(0);
    expect(out).toHaveLength(1);
    const rotated = JSON.parse(out[0]) as { id: string; name: string; token: string };
    expect(rotated.id).toBe(minted.id);
    expect(rotated.token).not.toBe(minted.token);
    expect(err).toHaveLength(1);
    expect(JSON.parse(err[0])).toMatchObject({ event: "gateway.device.rotated", deviceId: minted.id, name: "Chrome" });
    expect(err[0]).not.toContain(rotated.token);
    expect(err[0]).not.toContain(minted.token);
    expect(err[0]).not.toMatch(/psk/i);

    out.length = 0;
    err.length = 0;
    expect(runProvisionCli(["revoke", "--name", "Chrome", "--file", file], io)).toBe(0);
    expect(JSON.parse(out[0])).toEqual({ id: minted.id, name: "Chrome", revoked: true });
    expect(JSON.parse(err[0])).toMatchObject({ event: "gateway.device.revoked", deviceId: minted.id, name: "Chrome" });
    expect(err[0]).not.toContain(rotated.token);
    expect(readFileSync(file, "utf8")).not.toContain(rotated.token);
  });

  it("exits 1 when the device is missing and 2 for arguments it cannot act on", () => {
    const file = scratch();
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };

    expect(runProvisionCli(["revoke", "--id", "missing", "--file", file], io)).toBe(1);
    expect(err.join("\n")).toContain("no device with id missing");
    expect(out).toEqual([]);

    err.length = 0;
    expect(runProvisionCli(["revoke", "--file", file], io)).toBe(2);
    expect(runProvisionCli(["rotate", "--file", file], io)).toBe(2);
    expect(runProvisionCli(["revoke", "--id", "a", "--name", "b"], io)).toBe(2);
  });
});
