// GW-606: observability and audit for the web gateway. Everything here is unit-level with fakes and a fake clock:
// redaction never needs a real secret, metrics never need a real socket except the loopback health listener,
// alerts are driven by an injected clock, and lifecycle audit rows are written into an in-memory state database.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { b64u } from "../../src/e2e/credentials.ts";
import { parseConfig } from "../../src/gateway/config.ts";
import { listenHealth, type ListeningHealthServer } from "../../src/gateway/health.ts";
import { IdentityLeaseManager } from "../../src/gateway/lease.ts";
import {
  deviceAuditSink,
  LIFECYCLE_AUDIT,
  leaseAuditBridge,
  LifecycleAuditor,
} from "../../src/gateway/lifecycle-audit.ts";
import { startGateway } from "../../src/gateway/main.ts";
import {
  createGatewayLog,
  GatewayAlerts,
  GatewayMetrics,
  identityLabel,
  jsonLog,
  NOT_READY_ALERT,
  REDACTED,
  redactLogEvent,
} from "../../src/gateway/observability.ts";
import { provisionDevice, revokeProvisionedDevice, rotateProvisionedDevice } from "../../src/gateway/provision.ts";
import { Reconciler } from "../../src/gateway/reconcile.ts";
import { FakeSandboxProvider, type SandboxSpec } from "../../src/gateway/sandbox.ts";
import { GatewayStateDb } from "../../src/gateway/state-db.ts";
import { initialStatus, renderMetrics, shortLabel, type GatewayStatus } from "../../src/gateway/status.ts";

const ALICE = "id-alice";
const BOB = "id-bob";

const fakeJwt =
  "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSIsInRlbmFudCI6InQifQ.c2lnbmF0dXJlLXNpZ25hdHVyZS12YWx1ZQ";

function gatewayConfig(over: Record<string, unknown> = {}) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return parseConfig({
    v: 1,
    identityId: ALICE,
    deviceId: "dev_alice",
    hostUrl: "ws://127.0.0.1:1/v1/e2e",
    remoteStatic: b64u(new Uint8Array(spki.subarray(spki.length - 65))),
    psk: b64u(randomBytes(32)),
    app: "web-gateway/0.1.0",
    edge: { host: "127.0.0.1", port: 0 },
    health: { host: "127.0.0.1", port: 0 },
    ...over,
  });
}

function captureStdout(): { written: () => string; restore: () => void } {
  const original = process.stdout.write;
  const chunks: string[] = [];
  const wrapper = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const bound = (original as unknown as (...args: unknown[]) => boolean).bind(process.stdout);
    return typeof encodingOrCallback === "function"
      ? bound(chunk, encodingOrCallback)
      : bound(chunk, encodingOrCallback, callback);
  }) as typeof process.stdout.write;
  process.stdout.write = wrapper;
  return {
    written: () => chunks.join(""),
    restore: () => {
      process.stdout.write = original;
    },
  };
}

const spec = (identityId: string): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
});

const scratchDirs: string[] = [];
const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-gw606-"));
  scratchDirs.push(dir);
  return dir;
};

const openDbs: GatewayStateDb[] = [];
const openDb = (): GatewayStateDb => {
  const db = new GatewayStateDb(":memory:");
  openDbs.push(db);
  return db;
};

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GW-606 structured log redaction", () => {
  it("redacts psk, bridge secret, cookie, token, jwt and the raw identity from every log field", () => {
    const config = gatewayConfig();
    const pskText = b64u(config.secrets.psk);
    const remoteText = b64u(config.secrets.remoteStatic);
    const bridgeSecret = randomBytes(32).toString("base64url");
    const deviceToken = `omb_${randomBytes(24).toString("base64url")}`;
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = createGatewayLog(
      (event, fields) => events.push({ event, fields }),
      {
        identityId: config.identityId,
        deviceId: config.deviceId,
        cookieName: "omb_gw",
        secrets: [config.secrets.psk, config.secrets.remoteStatic],
      },
    );

    log("session", {
      identity: identityLabel(config.identityId),
      state: "open",
      close: 1000,
      carrier: "dc",
      attempt: 2,
      psk: pskText,
      secret: bridgeSecret,
      cookie: "omb_gw=session-cookie-value",
      token: deviceToken,
      identityId: config.identityId,
      deviceId: config.deviceId,
      authorization: `Bearer ${fakeJwt}`,
      nested: { bridgeSecret, keep: "ok" },
      list: [deviceToken, remoteText],
      note: `handshake used ${pskText} and ${bridgeSecret}`,
    });

    expect(events).toHaveLength(1);
    const fields = events[0].fields ?? {};
    const serialized = JSON.stringify(events);
    for (const secret of [
      pskText,
      Buffer.from(config.secrets.psk).toString("hex"),
      remoteText,
      bridgeSecret,
      deviceToken,
      fakeJwt,
      "session-cookie-value",
      config.identityId,
      config.deviceId,
    ]) {
      expect(serialized, `leaked ${secret}`).not.toContain(secret);
    }
    expect(fields).toMatchObject({
      identity: shortLabel(config.identityId),
      state: "open",
      close: 1000,
      carrier: "dc",
      attempt: 2,
    });
    expect(fields.nested).toEqual({ keep: "ok" });
    expect(fields.list).toEqual([REDACTED, REDACTED]);
    expect(fields.note).toBe(REDACTED);
    for (const dropped of ["psk", "secret", "cookie", "token", "identityId", "deviceId", "authorization"]) {
      expect(fields).not.toHaveProperty(dropped);
    }
  });

  it("redacts secret-shaped values even when the field name is innocuous or nested", () => {
    const token = `omb_${randomBytes(20).toString("base64url")}`;
    const psk = randomBytes(32).toString("base64url");
    const safe = redactLogEvent("session", {
      state: "open",
      port: 8080,
      opaque: token,
      raw: psk,
      header: `Bearer ${fakeJwt}`,
      fingerprint: `mb-${token}-suffix`,
      nested: { items: [{ value: psk }] },
    });
    expect(safe.event).toBe("session");
    expect(safe.fields).toMatchObject({ state: "open", port: 8080, opaque: REDACTED, raw: REDACTED });
    expect(safe.fields.header).toBe(REDACTED);
    expect(safe.fields.fingerprint).toBe(REDACTED);
    expect(safe.fields.nested).toEqual({ items: [{ value: REDACTED }] });
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(psk);
    expect(serialized).not.toContain(fakeJwt);
  });

  it("jsonLog redacts secret-shaped text without being given the config", () => {
    const token = `omb_${randomBytes(24).toString("base64url")}`;
    const psk = randomBytes(32).toString("base64url");
    const capture = captureStdout();
    try {
      jsonLog("gateway_started", {
        identity: "a1b2c3d4",
        state: "open",
        psk,
        token,
        cookie: "omb_gw=abc",
        authorization: `Bearer ${fakeJwt}`,
      });
    } finally {
      capture.restore();
    }
    const written = capture.written();
    const line = JSON.parse(written.trim()) as Record<string, unknown>;
    expect(line.event).toBe("gateway_started");
    expect(line.identity).toBe("a1b2c3d4");
    expect(line).not.toHaveProperty("psk");
    expect(line).not.toHaveProperty("token");
    expect(line).not.toHaveProperty("cookie");
    expect(line).not.toHaveProperty("authorization");
    expect(written).not.toContain(token);
    expect(written).not.toContain(psk);
    expect(written).not.toContain(fakeJwt);
  });

  it("startGateway logs only the short label, state, close code, carrier and retry count", async () => {
    const config = gatewayConfig();
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const running = await startGateway(config, (event, fields) => events.push({ event, fields }));
    try {
      expect(events.some((entry) => entry.event === "gateway_started")).toBe(true);
      const session = events.find((entry) => entry.event === "session");
      expect(session?.fields).toMatchObject({
        identity: shortLabel(config.identityId),
        state: "connecting",
        attempt: 0,
        close: null,
        carrier: "ws",
      });
      const started = events.find((entry) => entry.event === "gateway_started");
      expect(started?.fields).toMatchObject({ identity: shortLabel(config.identityId) });
      expect(started?.fields).not.toHaveProperty("identityId");
      expect(started?.fields).not.toHaveProperty("deviceId");
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(config.identityId);
      expect(serialized).not.toContain(config.deviceId);
      expect(serialized).not.toContain(b64u(config.secrets.psk));
      expect(serialized).not.toContain(b64u(config.secrets.remoteStatic));
    } finally {
      await running.stop();
    }
  });
});

describe("GW-606 metrics counters", () => {
  it("counts not-ready sandboxes, restarts, reconnects and lease switches under the short label", () => {
    const metrics = new GatewayMetrics();
    metrics.observeStatus(ALICE, { ...initialStatus(0), state: "backoff", attempt: 2, reconnects: 1 });
    metrics.observeStatus(BOB, { ...initialStatus(0), state: "open", reconnects: 3 });
    metrics.recordRestart(ALICE, 2);
    metrics.recordLeaseSwitch(ALICE);
    metrics.recordAlert(ALICE, NOT_READY_ALERT);

    const aliceCounters = metrics.snapshot(ALICE);
    expect(aliceCounters).toMatchObject({
      notReady: 1,
      sandboxesNotReady: 1,
      restarts: 2,
      reconnects: 1,
      leaseSwitches: 1,
      alerts: { not_ready_too_long: 1 },
    });
    expect(metrics.snapshot(BOB)).toMatchObject({ notReady: 0, sandboxesNotReady: 1, restarts: 0, reconnects: 3, leaseSwitches: 0 });

    const config = gatewayConfig({ identityId: ALICE });
    const text = renderMetrics({
      config,
      status: { ...initialStatus(0), state: "backoff", attempt: 2, reconnects: 1 },
      now: 1_000,
      sessionAgeMs: 0,
      restartCount: 0,
      counters: aliceCounters,
    });
    const label = shortLabel(ALICE);
    expect(text).toContain(`omb_gateway_not_ready{identity="${label}"} 1`);
    expect(text).toContain("omb_gateway_sandboxes_not_ready 1");
    expect(text).toContain(`omb_gateway_restarts_total{identity="${label}"} 2`);
    expect(text).toContain(`omb_gateway_reconnects_total{identity="${label}"} 1`);
    expect(text).toContain(`omb_gateway_lease_switches_total{identity="${label}"} 1`);
    expect(text).toContain(`omb_gateway_alerts_total{identity="${label}",reason="not_ready_too_long"} 1`);
    expect(text).not.toContain(ALICE);
    expect(text).not.toContain(BOB);
  });

  it("exposes the counters on the existing /metrics path and never the raw identity", async () => {
    const config = gatewayConfig({ identityId: ALICE });
    const metrics = new GatewayMetrics();
    const status: GatewayStatus = { ...initialStatus(0), state: "backoff", reconnects: 2 };
    metrics.observeStatus(ALICE, status);
    metrics.recordRestart(ALICE, 1);
    metrics.recordLeaseSwitch(ALICE);
    const health: ListeningHealthServer = await listenHealth({
      config,
      status: () => status,
      now: () => 1_000,
      metrics: () => metrics.snapshot(ALICE),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${health.port}/metrics`);
      expect(response.status).toBe(200);
      const text = await response.text();
      const label = shortLabel(ALICE);
      expect(text).toContain(`omb_gateway_not_ready{identity="${label}"} 1`);
      expect(text).toContain("omb_gateway_sandboxes_not_ready 1");
      expect(text).toContain(`omb_gateway_restarts_total{identity="${label}"} 1`);
      expect(text).toContain(`omb_gateway_reconnects_total{identity="${label}"} 2`);
      expect(text).toContain(`omb_gateway_lease_switches_total{identity="${label}"} 1`);
      expect(text).not.toContain(ALICE);
      expect(text).not.toContain(b64u(config.secrets.psk));
    } finally {
      await health.close();
    }
  });
});

describe("GW-606 not-ready alert signal", () => {
  it("fires one structured warning past the budget and re-arms after the session recovers", () => {
    let now = 1_000;
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const metrics = new GatewayMetrics();
    const alerts = new GatewayAlerts({
      identityId: ALICE,
      clock: () => now,
      budgetMs: 30_000,
      log: (event, fields) => warnings.push({ event, fields }),
      metrics,
    });
    const backoff: GatewayStatus = {
      ...initialStatus(now),
      state: "backoff",
      attempt: 3,
      lastCloseCode: 1006,
      carrier: "ws",
    };

    expect(alerts.observe(backoff)).toBeNull();
    now += 29_999;
    expect(alerts.observe(backoff)).toBeNull();
    expect(warnings).toHaveLength(0);

    now += 1;
    const signal = alerts.observe(backoff);
    expect(signal).toEqual({
      alert: NOT_READY_ALERT,
      level: "warn",
      at: 31_000,
      identity: shortLabel(ALICE),
      state: "backoff",
      carrier: "ws",
      close: 1006,
      attempt: 3,
      notReadyMs: 30_000,
      budgetMs: 30_000,
    });
    expect(warnings).toEqual([{ event: "gateway_not_ready_too_long", fields: signal }]);
    expect(JSON.stringify(warnings)).not.toContain(ALICE);

    now += 10_000;
    expect(alerts.observe(backoff)).toBeNull();
    expect(metrics.snapshot(ALICE).alerts).toEqual({ not_ready_too_long: 1 });

    alerts.observe({ ...initialStatus(now), state: "open" });
    now += 1;
    expect(alerts.observe(backoff)).toBeNull();
    now += 30_000;
    expect(alerts.observe(backoff)).not.toBeNull();
    expect(metrics.snapshot(ALICE).alerts).toEqual({ not_ready_too_long: 2 });
  });
});

describe("GW-606 lifecycle audit", () => {
  it("writes secret-free audit rows for provisioning, rotation, revoke, lease acquire, start and stop", async () => {
    const db = openDb();
    const auditor = new LifecycleAuditor({ store: db, clock: () => 5_000 });
    const devicesFile = join(scratchDir(), "devices.json");

    const provisioned = provisionDevice({ name: "GW-606 browser", file: devicesFile, now: 100, audit: deviceAuditSink(auditor) });
    if (!provisioned.ok) throw new Error(provisioned.error);
    const rotated = rotateProvisionedDevice({
      id: provisioned.device.id,
      file: devicesFile,
      now: 200,
      audit: deviceAuditSink(auditor),
    });
    if (!rotated.ok) throw new Error(rotated.error);
    const revoked = revokeProvisionedDevice({
      id: provisioned.device.id,
      file: devicesFile,
      now: 300,
      audit: deviceAuditSink(auditor),
    });
    expect(revoked.ok).toBe(true);

    db.requestRunning(ALICE, spec(ALICE), 1);
    const metrics = new GatewayMetrics();
    const leases = new IdentityLeaseManager({
      store: db,
      hostId: "host-a",
      ttlMs: 60_000,
      clock: () => 1_000,
      audit: leaseAuditBridge({ auditor, metrics }),
    });
    expect(leases.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1 });

    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({
      provider,
      store: db,
      clock: () => 2_000,
      audit: (entry) => {
        auditor.reconcile(entry);
      },
    });
    const created = await reconciler.desiredRunning(ALICE, spec(ALICE));
    expect(created.action).toBe("created");
    const stopped = await reconciler.desiredStopped(ALICE);
    expect(stopped.action).toBe("stopped");

    const rows = db.listAudit(1_000);
    const events = rows.map((row) => row.event);
    expect(events).toEqual([
      LIFECYCLE_AUDIT.provisioned,
      LIFECYCLE_AUDIT.rotated,
      LIFECYCLE_AUDIT.revoked,
      "lease_acquired",
      LIFECYCLE_AUDIT.started,
      LIFECYCLE_AUDIT.stopped,
    ]);

    const serialized = JSON.stringify(rows);
    for (const leaked of [
      provisioned.device.id,
      provisioned.device.token,
      rotated.device.token,
      ALICE,
      provisioned.device.name,
    ]) {
      expect(serialized, `audit leaked ${leaked}`).not.toContain(leaked);
    }
    expect(serialized).not.toMatch(/omb_|psk|secret|token|password|passwd|bearer|authorization/i);
    for (const row of rows) {
      expect(row.identityId).toMatch(/^[0-9a-f]{8}$/);
      expect(row.detail.label).toBe(row.identityId);
    }
    const byEvent = new Map(rows.map((row) => [row.event, row]));
    expect(byEvent.get(LIFECYCLE_AUDIT.provisioned)?.detail).toEqual({ label: shortLabel(provisioned.device.id) });
    expect(byEvent.get("lease_acquired")?.identityId).toBe(shortLabel(ALICE));
    expect(byEvent.get(LIFECYCLE_AUDIT.started)?.detail).toMatchObject({
      label: shortLabel(ALICE),
      action: "created",
      state: "running",
    });
    expect(byEvent.get(LIFECYCLE_AUDIT.stopped)?.detail).toMatchObject({
      label: shortLabel(ALICE),
      action: "stopped",
      state: "stopped",
    });
  });

  it("counts a lease switch when another host takes the lease, through the same audit bridge", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 1);
    const auditor = new LifecycleAuditor({ store: db, clock: () => 1_000 });
    const metrics = new GatewayMetrics();
    const bridge = leaseAuditBridge({ auditor, metrics });
    let now = 1_000;
    const a = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 100, clock: () => now, audit: bridge });
    const b = new IdentityLeaseManager({
      store: db,
      hostId: "host-b",
      ttlMs: 100,
      clock: () => now,
      allowCrossHostFailover: true,
      audit: bridge,
    });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1 });
    expect(metrics.snapshot(ALICE).leaseSwitches).toBe(0);
    now = 1_200;
    expect(b.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2 });
    expect(metrics.snapshot(ALICE).leaseSwitches).toBe(1);

    const acquired = db.listAudit(1_000).filter((row) => row.event === "lease_acquired");
    expect(acquired).toHaveLength(2);
    expect(acquired.map((row) => row.detail.hostId)).toEqual(["host-a", "host-b"]);
    expect(acquired.map((row) => row.detail.epoch)).toEqual([1, 2]);
    expect(acquired.every((row) => row.identityId === shortLabel(ALICE))).toBe(true);
    expect(JSON.stringify(db.listAudit(1_000))).not.toContain(ALICE);
  });
});
