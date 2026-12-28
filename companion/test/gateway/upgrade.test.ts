// GW-703: rolling upgrade, rollback, circuit breaker and supply-chain pinning, driven through the fake provider and
// an injected clock so every decision is asserted without Docker, KVM or real time passing.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DesiredStateStore, Reconciler } from "../../src/gateway/reconcile.ts";
import {
  FakeSandboxProvider,
  sandboxName,
  type FakeSandboxOptions,
  type SandboxProvider,
  type SandboxSpec,
} from "../../src/gateway/sandbox.ts";
import {
  assertPinnedImage,
  DEFAULT_VERSIONS_FILE,
  gatewayImage,
  isPinnedImage,
  loadVersionLock,
  parseVersionLock,
  pinnedImage,
  RollingUpgrade,
  VersionLockError,
  type RollingUpgradeOptions,
  type VersionLock,
} from "../../src/gateway/upgrade.ts";

const ALICE = "id-alice";
const BOB = "id-bob";
const CAROL = "id-carol";

const OLD_DIGEST = `sha256:${"1".repeat(64)}`;
const NEW_DIGEST = `sha256:${"2".repeat(64)}`;
const PREVIOUS_DIGEST = `sha256:${"3".repeat(64)}`;
const OLD_IMAGE = `omb-gateway@${OLD_DIGEST}`;
const NEW_IMAGE = `omb-gateway@${NEW_DIGEST}`;
const PREVIOUS_IMAGE = `omb-gateway@${PREVIOUS_DIGEST}`;

const spec = (identityId: string, image = OLD_IMAGE): SandboxSpec => ({
  identityId,
  image,
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
});

class RecordingProvider implements SandboxProvider {
  readonly fake: FakeSandboxProvider;
  readonly ensured: SandboxSpec[] = [];
  failImage: string | null = null;
  onCall: ((op: string, name: string) => void) | null = null;

  constructor(options: FakeSandboxOptions = {}) {
    this.fake = new FakeSandboxProvider(options);
  }

  async ensure(spec: SandboxSpec) {
    const name = sandboxName(spec.identityId);
    this.onCall?.("ensure", name);
    this.ensured.push(spec);
    const info = await this.fake.ensure(spec);
    if (this.failImage === spec.image) {
      this.fake.markFailed(name, "gateway exited after start");
    }
    return info;
  }

  start(name: string) {
    this.onCall?.("start", name);
    return this.fake.start(name);
  }

  stop(name: string) {
    this.onCall?.("stop", name);
    return this.fake.stop(name);
  }

  remove(name: string) {
    this.onCall?.("remove", name);
    return this.fake.remove(name);
  }

  inspect(name: string) {
    this.onCall?.("inspect", name);
    return this.fake.inspect(name);
  }
}

const ops = (provider: RecordingProvider, identityId: string): string[] =>
  provider.fake.calls.filter((call) => call.name === sandboxName(identityId)).map((call) => call.op);

const waitFor = async (check: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

let dir: string;
let desiredFile: string;
let upgradeFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-gw-upgrade-"));
  desiredFile = join(dir, "gateway-desired.json");
  upgradeFile = join(dir, "gateway-upgrade.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type UpgradeOverrides = Pick<RollingUpgradeOptions, "health" | "maxConsecutiveFailures" | "baseDelayMs">;

async function setup(
  images: Record<string, string>,
  overrides: UpgradeOverrides = {},
  fakeOptions: FakeSandboxOptions = {},
) {
  let now = 10_000;
  const provider = new RecordingProvider(fakeOptions);
  const store = new DesiredStateStore(desiredFile);
  const reconciler = new Reconciler({ provider, store, clock: () => now });
  for (const [identityId, image] of Object.entries(images)) {
    await reconciler.desiredRunning(identityId, spec(identityId, image));
  }
  const upgrade = new RollingUpgrade({
    reconciler,
    provider,
    store,
    clock: () => now,
    stateFile: upgradeFile,
    maxConsecutiveFailures: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 8_000,
    ...overrides,
  });
  return {
    provider,
    store,
    reconciler,
    upgrade,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe("GW-703 supply-chain lock", () => {
  it("reads the pinned digest and runtime versions from deploy/gateway/versions.json", () => {
    const lock = loadVersionLock();
    expect(lock.schemaVersion).toBe(1);
    expect(lock.msbVersion).toBe("0.8.7");
    expect(lock.nodeDatachannelVersion).toBe("0.33.7");
    expect(lock.gateway.repository).toBe("omb-gateway");
    expect(lock.gateway.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(lock.gateway.previousGoodDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(DEFAULT_VERSIONS_FILE).toContain(join("deploy", "gateway", "versions.json"));

    const image = gatewayImage(lock.gateway);
    expect(image).toBe(`omb-gateway@${lock.gateway.digest}`);
    expect(isPinnedImage(image)).toBe(true);
    expect(gatewayImage(lock.gateway, lock.gateway.previousGoodDigest)).toBe(
      `omb-gateway@${lock.gateway.previousGoodDigest}`,
    );
  });

  it("reads an injected lock file and refuses mutable tags or malformed digests", () => {
    const fixture = join(dir, "versions.json");
    const lock: VersionLock = {
      schemaVersion: 1,
      msbVersion: "0.8.7",
      nodeDatachannelVersion: "0.33.7",
      gateway: {
        repository: "registry.local/omb-gateway",
        digest: NEW_DIGEST,
        previousGoodDigest: PREVIOUS_DIGEST,
      },
    };
    writeFileSync(fixture, JSON.stringify(lock));
    expect(gatewayImage(loadVersionLock(fixture).gateway)).toBe(`registry.local/omb-gateway@${NEW_DIGEST}`);

    expect(() =>
      parseVersionLock({
        ...lock,
        gateway: { ...lock.gateway, digest: "omb-gateway:latest" },
      }),
    ).toThrow(VersionLockError);
    expect(() => parseVersionLock({ ...lock, gateway: { ...lock.gateway, previousGoodDigest: "sha256:abc" } })).toThrow(
      VersionLockError,
    );
    expect(() => parseVersionLock({ ...lock, msbVersion: "latest" })).toThrow(VersionLockError);
    expect(() => assertPinnedImage("omb-gateway:0.1.0")).toThrow(/pinned by digest/);
    expect(() => assertPinnedImage(`omb-gateway@${NEW_DIGEST}`)).not.toThrow();
    expect(() => pinnedImage("omb-gateway", "sha256:nothex")).toThrow(/sha256/);
    expect(assertPinnedImage(PREVIOUS_IMAGE)).toBe(PREVIOUS_IMAGE);
  });

  it("refuses to roll out an image referenced by a mutable tag without touching the provider", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE });
    const before = ctx.provider.fake.calls.length;
    await expect(ctx.upgrade.rollout({ image: "omb-gateway:latest", identities: [ALICE] })).rejects.toThrow(
      /pinned by digest/,
    );
    expect(ctx.provider.fake.calls.length).toBe(before);
  });
});

describe("GW-703 rolling upgrade", () => {
  it("upgrades the canary first, then the rest one by one, stopping each old sandbox before starting the new one", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE, [BOB]: OLD_IMAGE, [CAROL]: OLD_IMAGE });
    const seededCalls = ctx.provider.fake.calls.length;
    ctx.provider.ensured.length = 0;

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE, BOB, CAROL] });

    expect(result.status).toBe("promoted");
    expect(result.upgraded).toEqual([ALICE, BOB, CAROL]);
    expect(result.rolledBack).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.failures).toBe(0);
    expect(ctx.provider.ensured.map((item) => [item.identityId, item.image])).toEqual([
      [ALICE, NEW_IMAGE],
      [BOB, NEW_IMAGE],
      [CAROL, NEW_IMAGE],
    ]);
    for (const identityId of [ALICE, BOB, CAROL]) {
      expect(ctx.store.get(identityId)?.spec?.image).toBe(NEW_IMAGE);
      expect(ops(ctx.provider, identityId)).toEqual([
        "inspect",
        "ensure",
        "inspect",
        "stop",
        "remove",
        "inspect",
        "ensure",
        "inspect",
      ]);
    }

    const timeline = ctx.provider.fake.calls.slice(seededCalls);
    const indices = [ALICE, BOB, CAROL].map((identityId) => ({
      first: timeline.findIndex((call) => call.name === sandboxName(identityId)),
      last: timeline.map((call) => call.name).lastIndexOf(sandboxName(identityId)),
    }));
    expect(indices[0].last).toBeLessThan(indices[1].first);
    expect(indices[1].last).toBeLessThan(indices[2].first);
    expect(ctx.upgrade.currentImage).toBe(NEW_IMAGE);
    expect(ctx.upgrade.previousGoodImage).toBe(OLD_IMAGE);
  });

  it("serializes a concurrent reconcile pass behind the upgrade so one identity never gets two sandboxes", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE }, {}, { createDelayMs: 30 });
    ctx.provider.ensured.length = 0;
    const before = ctx.provider.fake.calls.length;

    const rolling = ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    await waitFor(() => ctx.provider.ensured.some((item) => item.image === NEW_IMAGE));
    const concurrent = ctx.reconciler.reconcile(ALICE);
    const [result, pass] = await Promise.all([rolling, concurrent]);

    expect(result.status).toBe("promoted");
    expect(pass.action).toBe("running");
    expect(ctx.provider.ensured.filter((item) => item.image === NEW_IMAGE)).toHaveLength(1);
    expect(ctx.provider.ensured).toHaveLength(1);
    const rolloutCalls = ctx.provider.fake.calls.slice(before).map((call) => `${call.op}:${call.name}`);
    expect(rolloutCalls.filter((call) => call.startsWith("ensure:"))).toHaveLength(1);
    expect(ctx.provider.fake.names()).toEqual([sandboxName(ALICE)]);
  });

  it("aborts the rollout when the canary fails health and leaves the rest untouched", async () => {
    const ctx = await setup(
      { [ALICE]: OLD_IMAGE, [BOB]: OLD_IMAGE, [CAROL]: OLD_IMAGE },
      { health: (_identityId, candidate) => candidate.image !== NEW_IMAGE },
    );
    ctx.provider.ensured.length = 0;
    const before = ctx.provider.fake.calls.length;

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE, BOB, CAROL] });

    expect(result.status).toBe("aborted");
    expect(result.upgraded).toEqual([]);
    expect(result.rolledBack).toEqual([ALICE]);
    expect(result.failures).toBe(1);
    expect(result.error).toMatch(/health gate/);
    expect(ctx.provider.ensured.map((item) => [item.identityId, item.image])).toEqual([
      [ALICE, NEW_IMAGE],
      [ALICE, OLD_IMAGE],
    ]);
    const touched = new Set(ctx.provider.fake.calls.slice(before).map((call) => call.name));
    expect(touched).toEqual(new Set([sandboxName(ALICE)]));
    expect(ctx.store.get(ALICE)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.store.get(BOB)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.store.get(CAROL)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.upgrade.currentImage).toBeNull();
  });
});

describe("GW-703 rollback and circuit breaker", () => {
  it("rolls a post-start health failure back to the previous digest instead of leaving the new version running", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE });
    ctx.provider.ensured.length = 0;
    ctx.provider.failImage = NEW_IMAGE;

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });

    expect(result.status).toBe("aborted");
    expect(result.rolledBack).toEqual([ALICE]);
    expect(result.error).toMatch(/health gate/);
    expect(ctx.provider.ensured.map((item) => item.image)).toEqual([NEW_IMAGE, OLD_IMAGE]);
    expect(ctx.store.get(ALICE)?.spec).toEqual(spec(ALICE, OLD_IMAGE));
    expect(ctx.provider.fake.health(sandboxName(ALICE))).toMatchObject({ state: "running", ok: true });
    expect(ctx.provider.fake.names()).toEqual([sandboxName(ALICE)]);
  });

  it("stops after N consecutive failures, holds the image and keeps the previous sandbox running", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE }, { health: (_identityId, candidate) => candidate.image !== NEW_IMAGE });
    ctx.provider.ensured.length = 0;

    const first = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(first.status).toBe("aborted");
    expect(first.failures).toBe(1);
    expect(first.nextAttemptAt).toBe(ctx.now() + 1_000);

    const callsAfterFirst = ctx.provider.fake.calls.length;
    const backoff = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(backoff.status).toBe("backoff");
    expect(backoff.failures).toBe(1);
    expect(ctx.provider.fake.calls.length).toBe(callsAfterFirst);

    ctx.advance(1_000);
    const second = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(second.status).toBe("aborted");
    expect(second.failures).toBe(2);

    ctx.advance(2_000);
    const third = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(third.status).toBe("held");
    expect(third.failures).toBe(3);
    expect(ctx.upgrade.isHeld(NEW_IMAGE)).toBe(true);
    expect(ctx.provider.ensured.filter((item) => item.image === NEW_IMAGE)).toHaveLength(3);

    const callsAtHold = ctx.provider.fake.calls.length;
    ctx.advance(60_000);
    const fourth = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(fourth.status).toBe("held");
    expect(ctx.provider.fake.calls.length).toBe(callsAtHold);
    expect(ctx.provider.ensured.filter((item) => item.image === NEW_IMAGE)).toHaveLength(3);
    expect(ctx.store.get(ALICE)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.provider.fake.health(sandboxName(ALICE))).toMatchObject({ state: "running", ok: true });

    const fresh = new RollingUpgrade({
      reconciler: ctx.reconciler,
      provider: ctx.provider,
      store: ctx.store,
      clock: ctx.now,
      stateFile: upgradeFile,
    });
    expect(fresh.isHeld(NEW_IMAGE)).toBe(true);
    const persisted = await fresh.rollout({ image: NEW_IMAGE, identities: [ALICE] });
    expect(persisted.status).toBe("held");
    expect(ctx.provider.fake.calls.length).toBe(callsAtHold);

    fresh.reset(NEW_IMAGE);
    expect(fresh.isHeld(NEW_IMAGE)).toBe(false);
  });
});

describe("GW-703 revoked identities", () => {
  it("does not upgrade or resurrect a revoked identity, even when it is first in the rollout order", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE, [BOB]: OLD_IMAGE, [CAROL]: OLD_IMAGE });
    await ctx.reconciler.revoke(BOB);
    const before = ctx.provider.fake.calls.length;

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [BOB, ALICE, CAROL] });

    expect(result.status).toBe("promoted");
    expect(result.skipped).toEqual([BOB]);
    expect(result.upgraded).toEqual([ALICE, CAROL]);
    expect(ctx.store.get(BOB)?.desired).toBe("revoked");
    expect(ctx.store.get(BOB)?.removed).toBe(true);
    expect(ctx.store.get(BOB)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.provider.fake.calls.slice(before).filter((call) => call.name === sandboxName(BOB))).toEqual([]);
    expect(ctx.provider.fake.names()).not.toContain(sandboxName(BOB));

    await ctx.reconciler.reconcileOnce();
    expect(ctx.store.get(BOB)?.desired).toBe("revoked");
    expect(ctx.provider.fake.calls.slice(before).filter((call) => call.name === sandboxName(BOB))).toEqual([]);
  });

  it("stops upgrading an identity revoked while an earlier canary is being health-gated", async () => {
    let store: DesiredStateStore | null = null;
    const ctx = await setup(
      { [ALICE]: OLD_IMAGE, [BOB]: OLD_IMAGE },
      {
        health: (identityId) => {
          if (identityId === ALICE) store?.revoke(BOB);
          return true;
        },
      },
    );
    store = ctx.store;
    ctx.provider.ensured.length = 0;
    const before = ctx.provider.fake.calls.length;

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE, BOB] });

    expect(result.status).toBe("promoted");
    expect(result.upgraded).toEqual([ALICE]);
    expect(result.skipped).toEqual([BOB]);
    expect(ctx.store.get(BOB)?.desired).toBe("revoked");
    expect(ctx.store.get(BOB)?.spec?.image).toBe(OLD_IMAGE);
    expect(ctx.provider.ensured.map((item) => item.identityId)).toEqual([ALICE]);
    expect(ctx.provider.fake.calls.slice(before).filter((call) => call.name === sandboxName(BOB))).toEqual([]);
  });

  it("keeps a revocation that lands while the old sandbox is being removed", async () => {
    const ctx = await setup({ [ALICE]: OLD_IMAGE, [BOB]: OLD_IMAGE });
    ctx.provider.ensured.length = 0;
    ctx.provider.onCall = (op, name) => {
      if (op === "remove" && name === sandboxName(BOB)) ctx.store.revoke(BOB, ctx.now());
    };

    const result = await ctx.upgrade.rollout({ image: NEW_IMAGE, identities: [ALICE, BOB] });

    expect(result.status).toBe("promoted");
    expect(result.upgraded).toEqual([ALICE]);
    expect(result.skipped).toEqual([BOB]);
    expect(ctx.store.get(BOB)?.desired).toBe("revoked");
    expect(ctx.provider.ensured.filter((item) => item.identityId === BOB)).toEqual([]);
    await ctx.reconciler.reconcileOnce();
    expect(ctx.store.get(BOB)?.desired).toBe("revoked");
    expect(ctx.provider.fake.names()).not.toContain(sandboxName(BOB));
  });
});
