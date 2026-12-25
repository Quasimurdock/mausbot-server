// GW-601: the SQLite state database. Covers migration and refusal rules, the Reconciler seam across a controller
// restart, conditional writes between two connections, backup verification, and the promise that no plaintext
// credential ever reaches the file.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Reconciler } from "../../src/gateway/reconcile.ts";
import { FakeSandboxProvider, sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";
import {
  GatewayStateDb,
  SCHEMA_VERSION,
  StateConflictError,
  StateDbError,
  StateSecretError,
  verifyStateDb,
  type GatewayStateDbOptions,
} from "../../src/gateway/state-db.ts";

const ALICE = "id-alice";
const BOB = "id-bob";
const CAROL = "id-carol";
const DAVE = "id-dave";

const FAKE_PSK = "fakepsk_0123456789abcdef0123456789abcdef";
const FAKE_TOKEN = "omb_fakeToken0123456789abcdef0123456789abcdef";
const FAKE_BRIDGE_SECRET = "bridgeSecretFake0123456789abcdef0123456789";
const SAFE_REF = "kms://vault/omb-gw/credential-refs/id-alice";

const spec = (identityId: string, over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

const withRaw = <T>(path: string, run: (db: DatabaseSync) => T): T => {
  const raw = new DatabaseSync(path);
  try {
    return run(raw);
  } finally {
    raw.close();
  }
};

const ensureCalls = (provider: FakeSandboxProvider, name?: string): number =>
  provider.calls.filter((call) => call.op === "ensure" && (name === undefined || call.name === name)).length;

const callsOf = (provider: FakeSandboxProvider, name: string, op: string): number =>
  provider.calls.filter((call) => call.name === name && call.op === op).length;

const sandboxNames = (...identities: string[]): string[] => identities.map(sandboxName).sort();

let dir: string;
let file: string;
const opened: GatewayStateDb[] = [];

const openDb = (path: string = file, options?: GatewayStateDbOptions): GatewayStateDb => {
  const db = new GatewayStateDb(path, options);
  opened.push(db);
  return db;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-gw-state-db-"));
  file = join(dir, "gateway-state.db");
  opened.length = 0;
});

afterEach(() => {
  for (const db of opened) {
    try {
      db.close();
    } catch {
      // already closed by the test
    }
  }
  opened.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("GatewayStateDb schema and migrations", () => {
  it("creates the version 1 schema on a fresh file, and reopening is idempotent", () => {
    const db = openDb();
    expect(verifyStateDb(file)).toEqual({
      ok: true,
      integrity: "ok",
      schemaVersion: SCHEMA_VERSION,
      counts: { identities: 0, observed: 0, leases: 0, credential_refs: 0, audit: 0 },
    });
    withRaw(file, (raw) => {
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String(row.name));
      expect(tables).toEqual(expect.arrayContaining(["identities", "observed", "leases", "credential_refs", "audit"]));
      expect(raw.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: SCHEMA_VERSION });
      expect(raw.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
    });

    db.requestRunning(ALICE, spec(ALICE), 100);
    db.appendAudit("identity_running", { generation: 1 }, ALICE, 100);
    db.close();

    const reopened = openDb();
    expect(reopened.list().map((row) => row.identityId)).toEqual([ALICE]);
    expect(reopened.listAudit()).toHaveLength(1);
    expect(withRaw(file, (raw) => raw.prepare("PRAGMA user_version").get())).toMatchObject({
      user_version: SCHEMA_VERSION,
    });
    expect(reopened.appendAudit("identity_stopped", { generation: 2 }, ALICE, 200)).toBe(2);
  });

  it("refuses a database whose schema version is newer than this build", () => {
    withRaw(file, (raw) => {
      raw.exec("CREATE TABLE marker (value TEXT)");
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    });
    expect(() => new GatewayStateDb(file)).toThrow(StateDbError);
    expect(() => new GatewayStateDb(file)).toThrow(/newer/);
    withRaw(file, (raw) => {
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'marker'").get()).toBeDefined();
      expect(raw.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: SCHEMA_VERSION + 1 });
    });
  });

  it("refuses a corrupt file instead of starting from an empty state", () => {
    writeFileSync(file, "this is not a sqlite database, it is a stand-in for a damaged file\n");
    expect(() => new GatewayStateDb(file)).toThrow(StateDbError);
    expect(() => new GatewayStateDb(file)).toThrow(/cannot be used|not a database/);
    expect(readFileSync(file, "utf8")).toMatch(/stand-in for a damaged file/);
  });

  it("refuses a version 1 database whose identity row cannot be understood", () => {
    withRaw(file, (raw) => {
      raw.exec(`
        CREATE TABLE identities (
          identity_id TEXT PRIMARY KEY NOT NULL,
          desired TEXT NOT NULL,
          generation INTEGER NOT NULL,
          sandbox_name TEXT NOT NULL,
          spec_json TEXT,
          failures INTEGER NOT NULL,
          next_attempt_at INTEGER NOT NULL,
          removed INTEGER NOT NULL,
          last_state TEXT,
          edge_host TEXT,
          edge_port INTEGER,
          last_error TEXT,
          revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          reconciled_at INTEGER NOT NULL
        )
      `);
      raw.exec("PRAGMA user_version = 1");
      raw
        .prepare(
          `INSERT INTO identities (
             identity_id, desired, generation, sandbox_name, spec_json, failures, next_attempt_at, removed,
             last_state, edge_host, edge_port, last_error, revision, created_at, updated_at, reconciled_at
           ) VALUES ('id-broken', 'maybe', 1, 'omb-gw-x', NULL, 0, 0, 0, NULL, NULL, NULL, NULL, 1, 0, 0, 0)`,
        )
        .run();
    });
    expect(() => new GatewayStateDb(file)).toThrow(StateDbError);
    expect(() => new GatewayStateDb(file)).toThrow(/cannot be understood/);
    withRaw(file, (raw) => {
      expect(raw.prepare("SELECT COUNT(*) AS total FROM identities").get()).toMatchObject({ total: 1 });
    });
  });
});

describe("GatewayStateDb desired state", () => {
  it("persists the wish, generation and non-secret spec with the same rules as the JSON store", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 100);
    expect(db.get(ALICE)).toMatchObject({
      desired: "running",
      generation: 1,
      sandbox: sandboxName(ALICE),
      updatedAt: 100,
      failures: 0,
      nextAttemptAt: 0,
      removed: false,
      lastState: null,
      edge: null,
    });
    db.requestRunning(ALICE, spec(ALICE), 200);
    expect(db.get(ALICE)?.generation).toBe(1);
    db.requestRunning(ALICE, spec(ALICE, { memoryMb: 512 }), 300);
    expect(db.get(ALICE)?.generation).toBe(2);
    db.requestStopped(ALICE, 400);
    expect(db.get(ALICE)).toMatchObject({ desired: "stopped", generation: 3, updatedAt: 400 });
    db.requestStopped(ALICE, 500);
    expect(db.get(ALICE)?.generation).toBe(3);
    db.requestRunning(ALICE, spec(ALICE), 600);
    expect(db.get(ALICE)).toMatchObject({ desired: "running", generation: 4, updatedAt: 600 });

    const revoked = db.revoke("id-never-seen", 700);
    expect(revoked).toMatchObject({ desired: "revoked", generation: 1, removed: false });
    expect(revoked.spec).toBeUndefined();

    db.close();
    const reopened = openDb();
    expect(reopened.get(ALICE)).toMatchObject({
      desired: "running",
      generation: 4,
      sandbox: sandboxName(ALICE),
      updatedAt: 600,
      failures: 0,
      nextAttemptAt: 0,
      removed: false,
      lastState: null,
      edge: null,
    });
    expect(reopened.get(ALICE)?.spec).toEqual(spec(ALICE));
    expect(reopened.list().map((row) => row.identityId)).toEqual([ALICE, "id-never-seen"]);

    const stored = withRaw(file, (raw) =>
      raw.prepare("SELECT spec_json, created_at FROM identities WHERE identity_id = ?").get(ALICE),
    ) as { spec_json: string; created_at: number };
    expect(stored.created_at).toBe(100);
    expect(stored.spec_json).not.toMatch(/psk|token|secret|omb_/i);
    expect(JSON.parse(stored.spec_json)).toMatchObject({
      identityId: ALICE,
      image: "omb-gateway@sha256:abc",
      egress: { host: "10.1.53.108", port: 8810 },
      edgePort: 8080,
    });
  });

  it("refuses a spec that belongs to another identity or cannot build a sandbox", () => {
    const db = openDb();
    expect(() => db.requestRunning(ALICE, spec(BOB))).toThrow(/different identity/);
    expect(() => db.requestRunning(ALICE, spec(ALICE, { image: "  " }))).toThrow(/image/);
    expect(() => db.requestRunning(ALICE, spec(ALICE, { edgePort: 0 }))).toThrow(/edge port/);
    expect(db.list()).toEqual([]);
  });
});

describe("GW-601 crash recovery through the Reconciler", () => {
  it("survives a controller restart without losing identities or creating duplicate sandboxes", async () => {
    const provider = new FakeSandboxProvider();
    let now = 10_000;
    const store1 = openDb();
    const first = new Reconciler({ provider, store: store1, clock: () => now });

    expect(await first.desiredRunning(ALICE, spec(ALICE, { edgePort: 8081 }))).toMatchObject({
      action: "created",
      state: "running",
    });
    expect(await first.desiredRunning(BOB, spec(BOB, { edgePort: 8082 }))).toMatchObject({
      action: "created",
      state: "running",
    });
    expect(await first.desiredStopped(CAROL)).toMatchObject({ action: "none", desired: "stopped" });
    expect(await first.desiredRunning(DAVE, spec(DAVE, { edgePort: 8083 }))).toMatchObject({
      action: "created",
      state: "running",
    });
    expect(await first.revoke(DAVE)).toMatchObject({ action: "removed", desired: "revoked", state: "missing" });

    expect(provider.names()).toEqual(sandboxNames(ALICE, BOB));
    expect(ensureCalls(provider)).toBe(3);
    const beforeRestart = provider.calls.length;

    store1.close();

    now = 20_000;
    const store2 = openDb();
    expect(
      store2.list().map((row) => ({ id: row.identityId, desired: row.desired, generation: row.generation })),
    ).toEqual([
      { id: ALICE, desired: "running", generation: 1 },
      { id: BOB, desired: "running", generation: 1 },
      { id: CAROL, desired: "stopped", generation: 1 },
      { id: DAVE, desired: "revoked", generation: 2 },
    ]);
    expect(store2.get(ALICE)?.spec).toEqual(spec(ALICE, { edgePort: 8081 }));
    expect(store2.get(BOB)?.spec).toEqual(spec(BOB, { edgePort: 8082 }));

    const second = new Reconciler({ provider, store: store2, clock: () => now });
    const restarted = await second.reconcileOnce();
    const entryFor = (identityId: string) => restarted.find((entry) => entry.identityId === identityId);
    expect(entryFor(ALICE)).toMatchObject({
      action: "running",
      desired: "running",
      state: "running",
      generation: 1,
      failures: 0,
    });
    expect(entryFor(BOB)).toMatchObject({ action: "running", desired: "running", state: "running", generation: 1 });
    expect(entryFor(CAROL)).toMatchObject({ action: "none", desired: "stopped", state: "missing" });
    expect(entryFor(DAVE)).toMatchObject({ action: "none", desired: "revoked", state: "missing" });

    const afterRestart = provider.calls.slice(beforeRestart);
    expect(afterRestart.filter((call) => call.op === "ensure")).toEqual([]);
    expect(afterRestart.filter((call) => call.op === "start" || call.op === "remove")).toEqual([]);
    expect(ensureCalls(provider)).toBe(3);
    expect(ensureCalls(provider, sandboxName(ALICE))).toBe(1);
    expect(ensureCalls(provider, sandboxName(BOB))).toBe(1);
    expect(provider.names()).toEqual(sandboxNames(ALICE, BOB));
    expect(store2.list()).toHaveLength(4);
    expect(store2.get(ALICE)?.edge).toEqual({ host: "127.0.0.1", port: 8081 });
    expect(store2.get(BOB)?.edge).toEqual({ host: "127.0.0.1", port: 8082 });

    const observed = withRaw(file, (raw) =>
      raw
        .prepare("SELECT identity_id, state, edge_host, edge_port, observed_at FROM observed ORDER BY identity_id")
        .all(),
    ) as {
      identity_id: string;
      state: string;
      edge_host: string | null;
      edge_port: number | null;
      observed_at: number;
    }[];
    expect(observed).toEqual([
      { identity_id: ALICE, state: "running", edge_host: "127.0.0.1", edge_port: 8081, observed_at: 20_000 },
      { identity_id: BOB, state: "running", edge_host: "127.0.0.1", edge_port: 8082, observed_at: 20_000 },
      { identity_id: CAROL, state: "missing", edge_host: null, edge_port: null, observed_at: 20_000 },
      { identity_id: DAVE, state: "missing", edge_host: null, edge_port: null, observed_at: 10_000 },
    ]);

    provider.crash(sandboxName(ALICE));
    const recovered = await second.reconcileOnce();
    expect(recovered.find((entry) => entry.identityId === ALICE)).toMatchObject({
      action: "started",
      state: "running",
    });
    expect(provider.names()).toEqual(sandboxNames(ALICE, BOB));
    expect(ensureCalls(provider, sandboxName(ALICE))).toBe(2);
    expect(callsOf(provider, sandboxName(ALICE), "start")).toBe(1);
  });

  it("does not resurrect a stopped or revoked identity after a restart", async () => {
    const provider = new FakeSandboxProvider();
    let now = 1_000;
    const store1 = openDb();
    const first = new Reconciler({ provider, store: store1, clock: () => now });
    await first.desiredRunning(ALICE, spec(ALICE, { edgePort: 8091 }));
    await first.desiredRunning(BOB, spec(BOB, { edgePort: 8092 }));
    await first.desiredRunning(CAROL, spec(CAROL, { edgePort: 8093 }));
    expect(await first.desiredStopped(ALICE)).toMatchObject({
      action: "stopped",
      state: "stopped",
      desired: "stopped",
    });
    expect(await first.revoke(BOB)).toMatchObject({ action: "removed", desired: "revoked" });
    expect(provider.names()).toEqual(sandboxNames(ALICE, CAROL));
    const beforeRestart = provider.calls.length;
    store1.close();

    now = 2_000;
    const store2 = openDb();
    const second = new Reconciler({ provider, store: store2, clock: () => now });
    for (let pass = 0; pass < 3; pass += 1) {
      const entries = await second.reconcileOnce();
      expect(entries.find((entry) => entry.identityId === ALICE)).toMatchObject({
        action: "none",
        desired: "stopped",
        state: "stopped",
      });
      expect(entries.find((entry) => entry.identityId === BOB)).toMatchObject({
        action: "none",
        desired: "revoked",
        state: "missing",
      });
      expect(entries.find((entry) => entry.identityId === CAROL)).toMatchObject({
        action: "running",
        desired: "running",
        state: "running",
      });
    }
    const afterRestart = provider.calls.slice(beforeRestart);
    expect(afterRestart.filter((call) => call.op !== "inspect")).toEqual([]);
    expect(provider.names()).toEqual(sandboxNames(ALICE, CAROL));
    expect((await provider.inspect(sandboxName(ALICE))).state).toBe("stopped");
    expect(store2.get(ALICE)).toMatchObject({
      desired: "stopped",
      generation: 2,
      lastState: "stopped",
      edge: null,
    });
    expect(store2.get(BOB)).toMatchObject({
      desired: "revoked",
      generation: 2,
      removed: true,
      lastState: "missing",
      edge: null,
    });
  });
});

describe("GW-601 write conflicts", () => {
  it("a stale save from a second connection is rejected and keeps the first writer's value", () => {
    const db1 = openDb();
    db1.requestRunning(ALICE, spec(ALICE), 100);
    const db2 = openDb();
    expect(db2.get(ALICE)?.generation).toBe(1);

    const first = db1.get(ALICE);
    if (!first) throw new Error("missing identity");
    first.failures = 3;
    first.lastState = "failed";
    db1.save();

    const second = db2.get(ALICE);
    if (!second) throw new Error("missing identity");
    second.failures = 9;
    second.lastState = "failed";
    let caught: unknown;
    try {
      db2.save();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StateConflictError);
    expect((caught as StateConflictError).code).toBe("STATE_CONFLICT");
    expect((caught as StateConflictError).identityId).toBe(ALICE);

    expect(db1.get(ALICE)?.failures).toBe(3);
    const fresh = openDb();
    expect(fresh.get(ALICE)).toMatchObject({ failures: 3, lastState: "failed" });

    db2.reload();
    expect(db2.get(ALICE)).toMatchObject({ failures: 3, lastState: "failed" });
    const retried = db2.get(ALICE);
    if (!retried) throw new Error("missing identity");
    retried.failures = 4;
    db2.save();
    db1.reload();
    expect(db1.get(ALICE)?.failures).toBe(4);
  });

  it("compareAndSet refuses a stale generation or revision and leaves the row untouched", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 100);
    const updated = db.compareAndSet(
      ALICE,
      { generation: 1, revision: 1 },
      (record) => {
        record.desired = "stopped";
        record.generation = 2;
        record.updatedAt = 200;
      },
      200,
    );
    expect(updated).toMatchObject({ desired: "stopped", generation: 2, updatedAt: 200 });

    let staleGeneration: unknown;
    try {
      db.compareAndSet(ALICE, { generation: 1 }, (record) => {
        record.desired = "running";
        record.generation = 3;
      });
    } catch (error) {
      staleGeneration = error;
    }
    expect(staleGeneration).toBeInstanceOf(StateConflictError);
    expect((staleGeneration as StateConflictError).message).toMatch(/generation/);

    let staleRevision: unknown;
    try {
      db.compareAndSet(ALICE, { generation: 2, revision: 1 }, (record) => {
        record.failures = 5;
      });
    } catch (error) {
      staleRevision = error;
    }
    expect(staleRevision).toBeInstanceOf(StateConflictError);

    let missing: unknown;
    try {
      db.compareAndSet("id-nobody", { generation: 1 }, () => {});
    } catch (error) {
      missing = error;
    }
    expect(missing).toBeInstanceOf(StateConflictError);

    db.reload();
    expect(db.get(ALICE)).toMatchObject({ desired: "stopped", generation: 2, failures: 0 });
    const fresh = openDb();
    expect(fresh.get(ALICE)).toMatchObject({ desired: "stopped", generation: 2, failures: 0 });
  });

  it("two connections racing a wish change keep a monotonic generation and never overwrite", () => {
    const db1 = openDb();
    db1.requestRunning(ALICE, spec(ALICE), 100);
    const db2 = openDb();

    db1.requestStopped(ALICE, 200);
    const second = db2.requestRunning(ALICE, spec(ALICE, { edgePort: 9999 }), 300);
    expect(second).toMatchObject({ desired: "running", generation: 3 });
    expect(second.spec).toEqual(spec(ALICE, { edgePort: 9999 }));
    expect(db2.get(ALICE)?.generation).toBe(3);

    db1.reload();
    expect(db1.get(ALICE)).toMatchObject({ desired: "running", generation: 3 });

    db2.requestStopped(ALICE, 400);
    const stale = db1.get(ALICE);
    if (!stale) throw new Error("missing identity");
    stale.failures = 7;
    expect(() => db1.save()).toThrow(StateConflictError);
    const fresh = openDb();
    expect(fresh.get(ALICE)).toMatchObject({ desired: "stopped", generation: 4, failures: 0 });
  });
});

describe("GW-601 backup and verification", () => {
  it("backupTo writes a standalone file that verifyStateDb and a fresh connection can open", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE, { edgePort: 8081 }), 100);
    db.requestRunning(BOB, spec(BOB, { edgePort: 8082 }), 100);
    db.compareAndSet(
      ALICE,
      { generation: 1 },
      (record) => {
        record.lastState = "running";
        record.edge = { host: "127.0.0.1", port: 8081 };
        record.reconciledAt = 150;
      },
      150,
    );
    db.putLease(ALICE, "host-a", 1, 60_000, 150);
    db.setCredentialRef(ALICE, SAFE_REF, { now: 150 });
    db.appendAudit("identity_running", { generation: 1, action: "created" }, ALICE, 150);

    const backup = join(dir, "backup.db");
    db.backupTo(backup);
    expect(existsSync(backup)).toBe(true);

    expect(verifyStateDb(backup)).toEqual({
      ok: true,
      integrity: "ok",
      schemaVersion: SCHEMA_VERSION,
      counts: { identities: 2, observed: 1, leases: 1, credential_refs: 1, audit: 1 },
    });
    withRaw(backup, (raw) => {
      expect(raw.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
      expect(raw.prepare("SELECT COUNT(*) AS total FROM identities").get()).toMatchObject({ total: 2 });
      expect(raw.prepare("SELECT identity_id, desired FROM identities ORDER BY identity_id").all()).toEqual([
        { identity_id: ALICE, desired: "running" },
        { identity_id: BOB, desired: "running" },
      ]);
    });

    const copy = openDb(backup);
    expect(copy.list()).toEqual(db.list());
    expect(copy.get(ALICE)?.edge).toEqual({ host: "127.0.0.1", port: 8081 });
    expect(copy.getLease(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1, expiresAt: 60_000 });
    expect(copy.getCredentialRef(ALICE)?.ciphertextRef).toBe(SAFE_REF);
    expect(copy.listAudit()).toEqual(db.listAudit());

    copy.requestRunning(BOB, spec(BOB, { edgePort: 9999 }), 500);
    expect(copy.get(BOB)?.generation).toBe(2);
    expect(db.get(BOB)?.generation).toBe(1);
  });

  it("refuses to overwrite an existing backup target and rejects corrupt files on verify", () => {
    const db = openDb();
    const backup = join(dir, "backup.db");
    db.backupTo(backup);
    expect(() => db.backupTo(backup)).toThrow(StateDbError);
    expect(() => db.backupTo(file)).toThrow(StateDbError);
    const broken = join(dir, "broken.db");
    writeFileSync(broken, "not a database\n");
    expect(() => verifyStateDb(broken)).toThrow(StateDbError);
  });
});

describe("GW-601 leases, credential references and audit", () => {
  it("putLease requires a monotonic epoch and an existing identity", () => {
    const db = openDb();
    db.requestStopped(ALICE, 50);
    expect(db.getLease(ALICE)).toBeUndefined();
    const first = db.putLease(ALICE, "ctrl-1", 1, 60_000, 50);
    expect(first).toEqual({ identityId: ALICE, ownerHost: "ctrl-1", epoch: 1, expiresAt: 60_000, updatedAt: 50 });
    expect(db.getLease(ALICE)).toEqual(first);
    expect(() => db.putLease(ALICE, "ctrl-2", 1, 70_000, 60)).toThrow(StateConflictError);
    expect(() => db.putLease(ALICE, "ctrl-2", 3, 70_000, 60)).toThrow(StateConflictError);
    const second = db.putLease(ALICE, "ctrl-2", 2, 70_000, 60);
    expect(second).toMatchObject({ ownerHost: "ctrl-2", epoch: 2, expiresAt: 70_000 });
    expect(db.deleteLease(ALICE, 1)).toBe(false);
    expect(db.deleteLease(ALICE, 2)).toBe(true);
    expect(db.getLease(ALICE)).toBeUndefined();

    let unknown: unknown;
    try {
      db.putLease("id-nobody", "ctrl-1", 1, 1, 1);
    } catch (error) {
      unknown = error;
    }
    expect(unknown).toBeInstanceOf(StateDbError);
    expect(unknown).not.toBeInstanceOf(StateConflictError);
  });

  it("credential references are opaque and refuse token- or psk-shaped strings", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 100);
    expect(db.getCredentialRef(ALICE)).toBeUndefined();
    const stored = db.setCredentialRef(ALICE, SAFE_REF, { now: 100 });
    expect(stored).toEqual({ identityId: ALICE, ciphertextRef: SAFE_REF, updatedAt: 100 });
    expect(db.getCredentialRef(ALICE)).toEqual(stored);

    expect(() => db.setCredentialRef(ALICE, FAKE_TOKEN)).toThrow(StateSecretError);
    expect(() => db.setCredentialRef(ALICE, `psk:${FAKE_PSK}`)).toThrow(StateSecretError);
    expect(() => db.setCredentialRef(ALICE, `kms://vault/${FAKE_BRIDGE_SECRET}`)).toThrow(StateSecretError);
    expect(() => db.setCredentialRef(ALICE, "kms://vault/ref with a space")).toThrow(StateDbError);
    expect(() => db.setCredentialRef(ALICE, "")).toThrow(StateDbError);
    expect(db.getCredentialRef(ALICE)?.ciphertextRef).toBe(SAFE_REF);

    expect(() =>
      db.setCredentialRef(ALICE, "kms://vault/ref-2", { expectedRef: "kms://vault/other" }),
    ).toThrow(StateConflictError);
    expect(() => db.setCredentialRef(ALICE, "kms://vault/ref-2", { expectedRef: null })).toThrow(StateConflictError);
    const rotated = db.setCredentialRef(ALICE, "kms://vault/ref-2", { expectedRef: SAFE_REF, now: 200 });
    expect(rotated).toMatchObject({ ciphertextRef: "kms://vault/ref-2", updatedAt: 200 });
    expect(db.getCredentialRef(ALICE)?.ciphertextRef).toBe("kms://vault/ref-2");

    let unknown: unknown;
    try {
      db.setCredentialRef("id-nobody", "kms://vault/ref", {});
    } catch (error) {
      unknown = error;
    }
    expect(unknown).toBeInstanceOf(StateDbError);
  });

  it("audit refuses secret-like detail and stores only secret-free events", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 100);
    const first = db.appendAudit("identity_running", { generation: 1, action: "created" }, ALICE, 110);
    const second = db.appendAudit("identity_stopped", {}, ALICE, 120);
    expect(second).toBe(first + 1);
    const before = db.listAudit();

    expect(() => db.appendAudit("leak_token", { note: `bearer ${FAKE_TOKEN}` }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit("leak_psk", { handshake: FAKE_PSK }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit("leak_bridge", { bridge: FAKE_BRIDGE_SECRET }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit("leak_nested", { list: [FAKE_TOKEN] }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit(FAKE_TOKEN, {}, ALICE)).toThrow(StateSecretError);
    expect(db.listAudit()).toEqual(before);

    const entries = db.listAudit();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: first,
      at: 110,
      event: "identity_running",
      identityId: ALICE,
      detail: { generation: 1, action: "created" },
    });
    expect(entries[1]).toMatchObject({ id: second, at: 120, event: "identity_stopped", identityId: ALICE, detail: {} });
    const rows = withRaw(file, (raw) => raw.prepare("SELECT detail_json FROM audit ORDER BY id").all()) as {
      detail_json: string;
    }[];
    for (const row of rows) expect(row.detail_json).not.toMatch(/omb_|psk|token|secret/i);
  });
});

describe("GW-601 no plaintext secrets", () => {
  it("neither the database file nor its backup contains a psk, token or bridge secret", () => {
    const db = openDb();
    db.requestRunning(ALICE, spec(ALICE), 100);
    db.setCredentialRef(ALICE, SAFE_REF, { now: 100 });
    db.appendAudit("identity_running", { generation: 1, action: "created" }, ALICE, 110);
    db.putLease(ALICE, "host-a", 1, 55_000, 110);

    expect(() => db.appendAudit("leak", { detail: FAKE_PSK }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit("leak", { detail: FAKE_TOKEN }, ALICE)).toThrow(StateSecretError);
    expect(() => db.appendAudit("leak", { detail: FAKE_BRIDGE_SECRET }, ALICE)).toThrow(StateSecretError);
    expect(() => db.setCredentialRef(ALICE, FAKE_TOKEN)).toThrow(StateSecretError);
    expect(() => db.setCredentialRef(ALICE, FAKE_PSK)).toThrow(StateSecretError);
    expect(() => db.requestRunning(BOB, spec(BOB, { image: `omb-gateway@sha256:${FAKE_TOKEN}` }))).toThrow(
      StateSecretError,
    );
    expect(db.get(BOB)).toBeUndefined();

    const backup = join(dir, "backup.db");
    db.backupTo(backup);
    db.close();

    const paths = [file, `${file}-wal`, `${file}-shm`, backup].filter((path) => existsSync(path));
    expect(paths).toContain(file);
    expect(paths).toContain(backup);
    for (const path of paths) {
      const bytes = readFileSync(path);
      for (const secret of [FAKE_PSK, FAKE_TOKEN, FAKE_BRIDGE_SECRET]) {
        expect(bytes.indexOf(Buffer.from(secret, "utf8"))).toBe(-1);
      }
    }
    expect(verifyStateDb(file).counts.identities).toBe(1);
    expect(verifyStateDb(backup).counts.identities).toBe(1);
    const stored = withRaw(file, (raw) =>
      raw.prepare("SELECT spec_json FROM identities WHERE identity_id = ?").get(ALICE),
    ) as { spec_json: string };
    expect(stored.spec_json).not.toMatch(/psk|token|secret|omb_/i);
  });
});
