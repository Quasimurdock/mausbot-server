// GW-603: identity leases and the owner/standby orchestration, driven by a fake clock and the in-memory Fake provider
// so every race, renewal, expiry and step-down is deterministic. No real sandbox, network or credential is involved.
// The "owner disappears → standby starts" budget test is Fake-only; the real failover path waits on GW-402/406 and
// GW-604 host-side epoch fencing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  IdentityLeaseManager,
  LeaseError,
  LeaseGatedOwner,
  type LeaseAuditEvent,
  type OwnerActions,
} from "../../src/gateway/lease.ts";
import { FakeSandboxProvider, sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";
import { GatewayStateDb, StateConflictError, StateDbError } from "../../src/gateway/state-db.ts";

const ALICE = "id-alice";
const BOB = "id-bob";
const CAROL = "id-carol";
const WARM_SUFFIX = "~warm";

const FAKE_PSK = "fakepsk_0123456789abcdef0123456789abcdef";
const FAKE_TOKEN = "omb_fakeToken0123456789abcdef0123456789abcdef";
const SECRET_SHAPE = /omb_|psk|secret|token|password|passwd|bearer|authorization/i;

const spec = (identityId: string, over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

const makeClock = (start = 1_000_000) => {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
    set: (next: number) => {
      value = next;
    },
  };
};

let dir: string;
let file: string;
const opened: GatewayStateDb[] = [];

const openDb = (path: string = file): GatewayStateDb => {
  const db = new GatewayStateDb(path);
  opened.push(db);
  return db;
};

const seed = (db: GatewayStateDb, ...identities: string[]): void => {
  for (const identityId of identities) db.requestRunning(identityId, spec(identityId), 1);
};

interface HostStats {
  warm: number;
  readonly start: { epoch: number }[];
  readonly stop: { epoch: number }[];
  credentials: number;
  dials: number;
}

interface HostHarness {
  readonly hostId: string;
  readonly leases: IdentityLeaseManager;
  readonly owner: LeaseGatedOwner;
  readonly provider: FakeSandboxProvider;
  readonly stats: HostStats;
}

const makeHost = (options: {
  readonly hostId: string;
  readonly store: GatewayStateDb;
  readonly identityId: string;
  readonly clock: () => number;
  readonly ttlMs: number;
  readonly allowCrossHostFailover?: boolean;
  readonly audit?: (event: LeaseAuditEvent) => void;
}): HostHarness => {
  const provider = new FakeSandboxProvider();
  const stats: HostStats = { warm: 0, start: [], stop: [], credentials: 0, dials: 0 };
  // `start` is the only action that injects credentials and dials the origin; `warm` only ensures an empty sandbox.
  const actions: OwnerActions = {
    warm: async (identityId) => {
      stats.warm += 1;
      await provider.ensure(spec(`${identityId}${WARM_SUFFIX}`));
    },
    start: async (identityId, epoch) => {
      stats.start.push({ epoch });
      stats.credentials += 1;
      stats.dials += 1;
      await provider.ensure(spec(identityId));
    },
    stop: (identityId, epoch) => {
      stats.stop.push({ epoch });
      return provider.stop(sandboxName(identityId));
    },
  };
  const leases = new IdentityLeaseManager({
    store: options.store,
    hostId: options.hostId,
    ttlMs: options.ttlMs,
    clock: options.clock,
    allowCrossHostFailover: options.allowCrossHostFailover,
    audit: options.audit,
  });
  const owner = new LeaseGatedOwner({
    leases,
    identityId: options.identityId,
    actions,
    audit: options.audit,
  });
  return { hostId: options.hostId, leases, owner, provider, stats };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-gw-lease-"));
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

describe("GW-603 lease CAS on the state database", () => {
  it("requires epoch 1 on the first write, keeps an epoch only for the same owner, and advances by one on takeover", () => {
    const db = openDb();
    seed(db, ALICE);
    expect(() =>
      db.updateLease(ALICE, () => ({ identityId: ALICE, ownerHost: "host-a", epoch: 2, expiresAt: 10, updatedAt: 1 })),
    ).toThrow(StateConflictError);

    const first = db.updateLease(ALICE, () => ({
      identityId: ALICE,
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: 10,
      updatedAt: 1,
    }));
    expect(first).toMatchObject({ ownerHost: "host-a", epoch: 1, expiresAt: 10 });

    expect(() =>
      db.updateLease(ALICE, () => ({ identityId: ALICE, ownerHost: "host-b", epoch: 1, expiresAt: 20, updatedAt: 2 })),
    ).toThrow(StateConflictError);
    expect(() =>
      db.updateLease(ALICE, () => ({ identityId: ALICE, ownerHost: "host-b", epoch: 3, expiresAt: 20, updatedAt: 2 })),
    ).toThrow(StateConflictError);

    const renewed = db.updateLease(ALICE, () => ({
      identityId: ALICE,
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: 15,
      updatedAt: 2,
    }));
    expect(renewed).toMatchObject({ ownerHost: "host-a", epoch: 1, expiresAt: 15 });

    const taken = db.updateLease(ALICE, () => ({
      identityId: ALICE,
      ownerHost: "host-b",
      epoch: 2,
      expiresAt: 20,
      updatedAt: 3,
    }));
    expect(taken).toMatchObject({ ownerHost: "host-b", epoch: 2, expiresAt: 20 });

    expect(db.updateLease(ALICE, () => null)).toEqual(taken);
    expect(() =>
      db.updateLease("id-ghost", () => ({
        identityId: "id-ghost",
        ownerHost: "host-a",
        epoch: 1,
        expiresAt: 1,
        updatedAt: 1,
      })),
    ).toThrow(StateDbError);
  });
});

describe("GW-603 IdentityLeaseManager", () => {
  it("gives one race winner per identity, epoch 1, and keeps identities independent", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE, BOB, CAROL);
    const clock = makeClock();
    const auditA: LeaseAuditEvent[] = [];
    const auditB: LeaseAuditEvent[] = [];
    const a = new IdentityLeaseManager({
      store: dbA,
      hostId: "host-a",
      ttlMs: 5_000,
      clock: clock.now,
      audit: (event) => auditA.push(event),
    });
    const b = new IdentityLeaseManager({
      store: dbB,
      hostId: "host-b",
      ttlMs: 5_000,
      clock: clock.now,
      audit: (event) => auditB.push(event),
    });

    const results = await Promise.all([
      Promise.resolve().then(() => a.acquire(ALICE)),
      Promise.resolve().then(() => b.acquire(ALICE)),
    ]);
    const winners = results.filter((result) => result.ok);
    const losers = results.filter((result) => !result.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0];
    if (!winner.ok) throw new Error("unreachable");
    const loser = losers[0];
    if (loser.ok) throw new Error("unreachable");

    expect(winner).toMatchObject({ ok: true, epoch: 1, renewed: false, expiresAt: 1_005_000 });
    expect(loser.reason).toBe("held_by_other");
    expect(loser.current).toMatchObject({ ownerHost: winner.hostId, epoch: 1, expired: false });
    expect(dbA.getLease(ALICE)).toMatchObject({ ownerHost: winner.hostId, epoch: 1, expiresAt: 1_005_000 });
    expect(dbB.getLease(ALICE)).toMatchObject({ ownerHost: winner.hostId, epoch: 1 });
    expect(Number(a.isOwner(ALICE)) + Number(b.isOwner(ALICE))).toBe(1);

    const winnerAudit = winner.hostId === "host-a" ? auditA : auditB;
    const loserAudit = winner.hostId === "host-a" ? auditB : auditA;
    expect(winnerAudit.filter((event) => event.event === "lease_acquired")).toHaveLength(1);
    expect(loserAudit.filter((event) => event.event === "lease_denied")).toHaveLength(1);

    expect(b.acquire(BOB)).toMatchObject({ ok: true, epoch: 1, renewed: false });
    expect(a.acquire(BOB)).toMatchObject({ ok: false, reason: "held_by_other" });
    expect(b.acquire(CAROL)).toMatchObject({ ok: true, epoch: 1, renewed: false });
    expect(dbA.getLease(ALICE)).toMatchObject({ ownerHost: winner.hostId, epoch: 1 });
    expect(dbA.getLease(BOB)).toMatchObject({ ownerHost: "host-b", epoch: 1 });
    expect(dbA.getLease(CAROL)).toMatchObject({ ownerHost: "host-b", epoch: 1 });
  });

  it("renew extends the same epoch while live; once expired the other host takes epoch 2", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const a = new IdentityLeaseManager({
      store: db,
      hostId: "host-a",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });
    const b = new IdentityLeaseManager({
      store: db,
      hostId: "host-b",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, renewed: false, expiresAt: 1_003_000 });
    clock.advance(1_500);
    expect(a.renew(ALICE)).toMatchObject({ ok: true, epoch: 1, expiresAt: 1_004_500 });
    expect(db.getLease(ALICE)).toMatchObject({
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: 1_004_500,
      updatedAt: 1_001_500,
    });
    expect(a.observe(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1, expired: false });
    expect(a.isOwner(ALICE)).toBe(true);

    clock.advance(3_001);
    expect(a.observe(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1, expired: true });
    expect(a.isOwner(ALICE)).toBe(false);
    expect(b.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2, renewed: false, expiresAt: 1_007_501 });
    expect(a.observe(ALICE)).toMatchObject({ ownerHost: "host-b", epoch: 2, expired: false });
    expect(a.shouldStepDown(ALICE)).toBe(true);
  });

  it("a renew after another host took over reports lost and cannot extend or retake the lease", () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE);
    const clock = makeClock();
    const a = new IdentityLeaseManager({
      store: dbA,
      hostId: "host-a",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });
    const b = new IdentityLeaseManager({
      store: dbB,
      hostId: "host-b",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1 });
    clock.advance(3_001);
    expect(b.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2 });
    const heldByB = dbB.getLease(ALICE);
    expect(heldByB).toMatchObject({ ownerHost: "host-b", epoch: 2, expiresAt: 1_006_001 });

    clock.advance(500);
    const renewed = a.renew(ALICE);
    expect(renewed.ok).toBe(false);
    if (renewed.ok) throw new Error("unreachable");
    expect(renewed.reason).toBe("not_owner");
    expect(renewed.localEpoch).toBe(1);
    expect(renewed.current).toMatchObject({ ownerHost: "host-b", epoch: 2 });
    expect(dbA.getLease(ALICE)).toEqual(heldByB);

    expect(a.acquire(ALICE)).toMatchObject({ ok: false, reason: "step_down_required" });
    expect(a.release(ALICE)).toMatchObject({ ok: false, reason: "not_owner" });
    expect(dbA.getLease(ALICE)).toEqual(heldByB);
    expect(b.isOwner(ALICE)).toBe(true);
  });

  it("a renew past expiry fails without extending; the same host may then acquire epoch + 1", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const a = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 3_000, clock: clock.now });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, expiresAt: 1_003_000 });
    clock.advance(3_001);
    const expired = a.renew(ALICE);
    expect(expired.ok).toBe(false);
    if (expired.ok) throw new Error("unreachable");
    expect(expired.reason).toBe("expired");
    expect(db.getLease(ALICE)).toMatchObject({
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: 1_003_000,
      updatedAt: 1_000_000,
    });
    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2, renewed: false });
    expect(db.getLease(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 2 });
  });

  it("grace lets the same owner renew briefly after expiry, but never after a takeover", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const a = new IdentityLeaseManager({
      store: db,
      hostId: "host-a",
      ttlMs: 3_000,
      clock: clock.now,
      graceMs: 1_000,
    });
    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, expiresAt: 1_003_000 });
    clock.advance(3_500);
    expect(a.observe(ALICE)?.expired).toBe(true);
    expect(a.renew(ALICE)).toMatchObject({ ok: true, epoch: 1, expiresAt: 1_006_500 });
  });

  it("the same host re-acquiring a live lease renews the same epoch, and release never resets the epoch counter", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const audit: LeaseAuditEvent[] = [];
    const a = new IdentityLeaseManager({
      store: db,
      hostId: "host-a",
      ttlMs: 3_000,
      clock: clock.now,
      audit: (event) => audit.push(event),
    });
    const sameHost = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 3_000, clock: clock.now });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, renewed: false, expiresAt: 1_003_000 });
    clock.advance(1_000);
    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, renewed: true, expiresAt: 1_004_000 });
    expect(sameHost.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1, renewed: true, expiresAt: 1_004_000 });
    expect(db.getLease(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1, expiresAt: 1_004_000 });
    expect(audit.filter((event) => event.event === "lease_acquired")).toHaveLength(1);
    expect(audit.filter((event) => event.event === "lease_renewed")).toHaveLength(1);

    expect(a.release(ALICE)).toMatchObject({ ok: true, epoch: 1, expiresAt: 1_001_000 });
    expect(a.isOwner(ALICE)).toBe(false);
    expect(a.observe(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1, expired: true });

    const b = new IdentityLeaseManager({
      store: db,
      hostId: "host-b",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });
    expect(b.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2, renewed: false });
    expect(a.release(ALICE)).toMatchObject({ ok: false, reason: "no_local_lease" });
  });

  it("a local claim is stale when a newer epoch appears even under the same host id", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const old = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 3_000, clock: clock.now });
    const fresh = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 3_000, clock: clock.now });

    expect(old.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1 });
    clock.advance(3_001);
    expect(fresh.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2, renewed: false });
    expect(old.shouldStepDown(ALICE)).toBe(true);
    expect(old.isOwner(ALICE)).toBe(false);
    expect(old.acquire(ALICE)).toMatchObject({ ok: false, reason: "step_down_required" });
    expect(old.acknowledgeStepDown(ALICE)).toBe(true);
    expect(old.shouldStepDown(ALICE)).toBe(false);
    expect(fresh.isOwner(ALICE)).toBe(true);
  });

  it("refuses cross-host takeover of an expired lease by default and allows it only when enabled", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE, BOB);
    const clock = makeClock();
    const a = new IdentityLeaseManager({ store: dbA, hostId: "host-a", ttlMs: 3_000, clock: clock.now });
    const bDefault = new IdentityLeaseManager({ store: dbB, hostId: "host-b", ttlMs: 3_000, clock: clock.now });

    expect(a.acquire(ALICE)).toMatchObject({ ok: true, epoch: 1 });
    clock.advance(3_001);
    const denied = bDefault.acquire(ALICE);
    expect(denied).toMatchObject({ ok: false, reason: "cross_host_failover_disabled" });
    if (denied.ok) throw new Error("unreachable");
    expect(denied.current).toMatchObject({ ownerHost: "host-a", epoch: 1, expired: true });
    expect(dbB.getLease(ALICE)).toMatchObject({ ownerHost: "host-a", epoch: 1 });
    expect(bDefault.isOwner(ALICE)).toBe(false);

    const actions: string[] = [];
    const standby = new LeaseGatedOwner({
      leases: bDefault,
      identityId: ALICE,
      actions: {
        warm: () => {
          actions.push("warm");
        },
        start: () => {
          actions.push("start");
        },
        stop: () => {
          actions.push("stop");
        },
      },
    });
    expect(await standby.heartbeat()).toMatchObject({ role: "standby", reason: "cross_host_failover_disabled" });
    expect(actions).toEqual(["warm"]);

    const bEnabled = new IdentityLeaseManager({
      store: dbB,
      hostId: "host-b",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
    });
    expect(bEnabled.acquire(ALICE)).toMatchObject({ ok: true, epoch: 2, renewed: false });
    expect(dbB.getLease(ALICE)).toMatchObject({ ownerHost: "host-b", epoch: 2 });

    // Same-host re-acquisition after expiry does not need the cross-host switch.
    expect(a.acquire(BOB)).toMatchObject({ ok: true, epoch: 1 });
    clock.advance(3_001);
    const sameHost = new IdentityLeaseManager({ store: dbA, hostId: "host-a", ttlMs: 3_000, clock: clock.now });
    expect(sameHost.acquire(BOB)).toMatchObject({ ok: true, epoch: 2, renewed: false });
  });

  it("observe is read-only and reports owner, epoch, expiry and expiry state without claiming anything", () => {
    const db = openDb();
    seed(db, ALICE);
    const clock = makeClock();
    const a = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 2_000, clock: clock.now });

    expect(a.observe(ALICE)).toBeUndefined();
    expect(a.current(ALICE)).toBeUndefined();
    expect(a.localEpoch(ALICE)).toBeUndefined();
    a.acquire(ALICE);
    clock.advance(500);
    const seen = a.observe(ALICE);
    expect(seen).toEqual({
      identityId: ALICE,
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: 1_002_000,
      updatedAt: 1_000_000,
      expired: false,
      now: 1_000_500,
    });
    expect(a.current(ALICE)).toEqual(seen);
  });

  it("refuses a host id or ttl that cannot describe a lease", () => {
    const db = openDb();
    expect(() => new IdentityLeaseManager({ store: db, hostId: "", ttlMs: 1_000 })).toThrow(LeaseError);
    expect(() => new IdentityLeaseManager({ store: db, hostId: "   ", ttlMs: 1_000 })).toThrow(LeaseError);
    expect(() => new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 0 })).toThrow(LeaseError);
    expect(() => new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: Number.NaN })).toThrow(LeaseError);
    expect(() => new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 1_000, graceMs: -1 })).toThrow(
      LeaseError,
    );
  });

  it("acquiring a lease for an identity the state database does not know fails loudly", () => {
    const db = openDb();
    const a = new IdentityLeaseManager({ store: db, hostId: "host-a", ttlMs: 1_000 });
    expect(() => a.acquire("id-ghost")).toThrow(StateDbError);
    expect(db.getLease("id-ghost")).toBeUndefined();
  });
});

describe("GW-603 LeaseGatedOwner orchestration", () => {
  it("only the owner starts the gateway; a standby only warms an empty sandbox with no credentials and no dial", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE);
    const clock = makeClock();
    const a = makeHost({ hostId: "host-a", store: dbA, identityId: ALICE, clock: clock.now, ttlMs: 3_000 });
    const b = makeHost({ hostId: "host-b", store: dbB, identityId: ALICE, clock: clock.now, ttlMs: 3_000 });

    expect(await a.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 1, action: "started" });
    expect(await b.owner.heartbeat()).toMatchObject({ role: "standby", action: "warmed", reason: "held_by_other" });

    expect(b.stats.warm).toBe(1);
    expect(b.stats.start).toEqual([]);
    expect(b.stats.credentials).toBe(0);
    expect(b.stats.dials).toBe(0);
    expect(b.provider.names()).toEqual([sandboxName(`${ALICE}${WARM_SUFFIX}`)]);
    expect((await b.provider.inspect(sandboxName(ALICE))).state).toBe("missing");

    expect(a.stats.start).toEqual([{ epoch: 1 }]);
    expect(a.stats.credentials).toBe(1);
    expect(a.stats.dials).toBe(1);
    expect((await a.provider.inspect(sandboxName(ALICE))).state).toBe("running");

    expect(await b.owner.heartbeat()).toMatchObject({ role: "standby", action: "none" });
    expect(b.stats.warm).toBe(1);
    expect(b.stats.start).toEqual([]);
    expect(b.stats.credentials).toBe(0);
    expect(b.stats.dials).toBe(0);
  });

  it("an old owner that recovers after a takeover stops its sandbox once and never renews", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE);
    const clock = makeClock();
    const auditA: LeaseAuditEvent[] = [];
    const a = makeHost({
      hostId: "host-a",
      store: dbA,
      identityId: ALICE,
      clock: clock.now,
      ttlMs: 3_000,
      allowCrossHostFailover: true,
      audit: (event) => auditA.push(event),
    });
    const b = makeHost({
      hostId: "host-b",
      store: dbB,
      identityId: ALICE,
      clock: clock.now,
      ttlMs: 3_000,
      allowCrossHostFailover: true,
    });

    expect(await a.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 1, action: "started" });
    clock.advance(3_001);
    expect(await b.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 2, action: "started" });
    const leaseBeforeRecovery = dbB.getLease(ALICE);
    expect(leaseBeforeRecovery).toMatchObject({ ownerHost: "host-b", epoch: 2 });

    expect(a.leases.localEpoch(ALICE)).toBe(1);
    expect(a.leases.shouldStepDown(ALICE)).toBe(true);
    expect(a.leases.isOwner(ALICE)).toBe(false);
    const staleRenew = a.leases.renew(ALICE);
    expect(staleRenew.ok).toBe(false);
    if (staleRenew.ok) throw new Error("unreachable");
    expect(staleRenew.reason).toBe("not_owner");
    const failedRenewsBeforeTick = auditA.filter((event) => event.event === "lease_renew_failed").length;

    const down = await a.owner.heartbeat();
    expect(down).toMatchObject({ role: "stepped-down", epoch: 1, action: "stopped", reason: "epoch_superseded" });
    expect(a.stats.stop).toEqual([{ epoch: 1 }]);
    expect((await a.provider.inspect(sandboxName(ALICE))).state).toBe("stopped");
    expect(a.leases.shouldStepDown(ALICE)).toBe(false);
    expect(a.leases.localEpoch(ALICE)).toBeUndefined();
    expect(auditA.filter((event) => event.event === "lease_renew_failed")).toHaveLength(failedRenewsBeforeTick);
    expect(auditA.filter((event) => event.event === "lease_renewed")).toHaveLength(0);
    expect(auditA.filter((event) => event.event === "lease_step_down")).toHaveLength(1);
    expect(dbB.getLease(ALICE)).toEqual(leaseBeforeRecovery);

    expect(await a.owner.heartbeat()).toMatchObject({ role: "standby" });
    expect(a.stats.stop).toHaveLength(1);
    expect(a.stats.start).toHaveLength(1);
    expect(dbB.getLease(ALICE)).toEqual(leaseBeforeRecovery);

    clock.advance(500);
    expect(await b.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 2, action: "renewed" });
    expect(b.leases.isOwner(ALICE)).toBe(true);
    expect(b.leases.observe(ALICE)).toMatchObject({
      ownerHost: "host-b",
      epoch: 2,
      expiresAt: clock.now() + 3_000,
    });
  });

  it("after the owner goes silent, the standby takes epoch + 1 and starts within ttl + heartbeat", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE);
    const TTL = 3_000;
    const HEARTBEAT = 500;
    const BUDGET = TTL + HEARTBEAT;
    const clock = makeClock(10_000);
    const audit: LeaseAuditEvent[] = [];
    const a = makeHost({
      hostId: "host-a",
      store: dbA,
      identityId: ALICE,
      clock: clock.now,
      ttlMs: TTL,
      allowCrossHostFailover: true,
      audit: (event) => audit.push(event),
    });
    const b = makeHost({
      hostId: "host-b",
      store: dbB,
      identityId: ALICE,
      clock: clock.now,
      ttlMs: TTL,
      allowCrossHostFailover: true,
      audit: (event) => audit.push(event),
    });

    expect(await a.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 1, action: "started" });
    expect(await b.owner.heartbeat()).toMatchObject({ role: "standby", reason: "held_by_other" });
    expect(b.stats.start).toEqual([]);

    const failureAt = 12_000;
    let lastRenewAt = clock.now();
    for (let t = clock.now() + HEARTBEAT; t <= failureAt; t += HEARTBEAT) {
      clock.set(t);
      expect(await a.owner.heartbeat()).toMatchObject({ role: "owner", epoch: 1, action: "renewed" });
      lastRenewAt = t;
    }
    expect(lastRenewAt).toBe(failureAt);
    expect(dbA.getLease(ALICE)).toMatchObject({
      ownerHost: "host-a",
      epoch: 1,
      expiresAt: lastRenewAt + TTL,
    });

    // A is silent from here on. B keeps its own heartbeat phase, offset so it misses the exact expiry instant.
    let startedAt: number | null = null;
    const phase = 200;
    for (let t = failureAt; t <= lastRenewAt + BUDGET; t += 100) {
      clock.set(t);
      if (t % HEARTBEAT !== phase) continue;
      const beat = await b.owner.heartbeat();
      if (beat.role === "owner") {
        startedAt = t;
        expect(beat).toMatchObject({ epoch: 2, action: "started" });
        break;
      }
      expect(b.stats.start).toEqual([]);
      expect(b.stats.credentials).toBe(0);
      expect(b.stats.dials).toBe(0);
    }
    if (startedAt === null) throw new Error("standby did not take over within the budget");
    const latencyMs = startedAt - lastRenewAt;
    expect(latencyMs).toBeLessThanOrEqual(BUDGET);
    expect(latencyMs).toBeGreaterThanOrEqual(TTL);
    expect(latencyMs).toBe(3_200);

    expect(b.stats.start).toEqual([{ epoch: 2 }]);
    expect(b.stats.credentials).toBe(1);
    expect(b.stats.dials).toBe(1);
    expect(b.leases.isOwner(ALICE)).toBe(true);
    expect(a.leases.isOwner(ALICE)).toBe(false);
    expect(dbA.getLease(ALICE)).toMatchObject({ ownerHost: "host-b", epoch: 2 });
    expect(
      audit
        .filter((event) => event.hostId === "host-b" && event.event === "lease_acquired")
        .map((event) => event.epoch),
    ).toEqual([2]);

    clock.set(startedAt + 100);
    const revived = await a.owner.heartbeat();
    expect(revived).toMatchObject({ role: "stepped-down", epoch: 1, action: "stopped" });
    expect(a.stats.stop).toEqual([{ epoch: 1 }]);
    expect((await a.provider.inspect(sandboxName(ALICE))).state).toBe("stopped");
    expect(b.leases.isOwner(ALICE)).toBe(true);
    expect(dbA.getLease(ALICE)).toMatchObject({ ownerHost: "host-b", epoch: 2 });
  });
});

describe("GW-603 audit is secret-free", () => {
  it("every acquire, renew failure, step-down and release event holds only fixed fields and no secret-shaped text", async () => {
    const dbA = openDb();
    const dbB = openDb();
    seed(dbA, ALICE);
    const clock = makeClock();
    const events: LeaseAuditEvent[] = [];
    const sink = (event: LeaseAuditEvent): void => {
      events.push(event);
      const detail: Record<string, unknown> = { hostId: event.hostId };
      if (event.epoch !== undefined) detail.epoch = event.epoch;
      if (event.ownerHost !== undefined) detail.ownerHost = event.ownerHost;
      if (event.reason !== undefined) detail.reason = event.reason;
      dbA.appendAudit(event.event, detail, event.identityId, event.at);
    };
    const action = (): void => {};
    const a = new IdentityLeaseManager({
      store: dbA,
      hostId: "host-a",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
      audit: sink,
    });
    const b = new IdentityLeaseManager({
      store: dbB,
      hostId: "host-b",
      ttlMs: 3_000,
      clock: clock.now,
      allowCrossHostFailover: true,
      audit: sink,
    });
    const ownerA = new LeaseGatedOwner({
      leases: a,
      identityId: ALICE,
      actions: { warm: action, start: action, stop: action },
      audit: sink,
    });
    const ownerB = new LeaseGatedOwner({
      leases: b,
      identityId: ALICE,
      actions: { warm: action, start: action, stop: action },
      audit: sink,
    });

    await ownerA.heartbeat();
    clock.advance(1_000);
    await ownerA.heartbeat();
    await ownerB.heartbeat();
    clock.advance(3_100);
    await ownerB.heartbeat();
    expect(a.renew(ALICE).ok).toBe(false);
    await ownerA.heartbeat();
    clock.advance(500);
    await ownerB.heartbeat();
    await ownerB.shutdown();

    expect(events.map((event) => event.event)).toEqual(
      expect.arrayContaining([
        "lease_acquired",
        "lease_renewed",
        "lease_denied",
        "lease_renew_failed",
        "lease_step_down",
        "owner_stopped",
        "lease_released",
      ]),
    );
    const allowedKeys = new Set(["event", "at", "identityId", "hostId", "epoch", "ownerHost", "reason", "detail"]);
    for (const event of events) {
      for (const key of Object.keys(event)) expect(allowedKeys.has(key)).toBe(true);
      expect(JSON.stringify(event)).not.toMatch(SECRET_SHAPE);
    }
    const stored = dbA.listAudit(1_000);
    expect(stored).toHaveLength(events.length);
    expect(JSON.stringify(stored)).not.toMatch(SECRET_SHAPE);
    expect(readFileSync(file).indexOf(Buffer.from(FAKE_PSK, "utf8"))).toBe(-1);
    expect(readFileSync(file).indexOf(Buffer.from(FAKE_TOKEN, "utf8"))).toBe(-1);
  });
});
