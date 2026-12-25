// GW-405: the single-host reconcile loop, driven through the Fake provider and an injected clock, so every decision
// (create, start, replace, back off, remove, never resurrect) is asserted without a hypervisor or a real second passing.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  backoffDelay,
  DesiredStateError,
  DesiredStateStore,
  Reconciler,
} from "../../src/gateway/reconcile.ts";
import { FakeSandboxProvider, sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";

const ALICE = "id-alice";
const BOB = "id-bob";

const spec = (identityId: string, over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

const ops = (provider: FakeSandboxProvider, name: string): string[] =>
  provider.calls.filter((call) => call.name === name).map((call) => call.op);

const waitFor = async (check: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-gw-reconcile-"));
  file = join(dir, "gateway-desired.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const store = (): DesiredStateStore => new DesiredStateStore(file);

describe("backoffDelay", () => {
  it("doubles from the base and stops at the cap", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelay(n, 1_000, 8_000))).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000, 8_000,
    ]);
  });
});

describe("DesiredStateStore", () => {
  it("persists the wish, its generation and the non-secret spec, and holds no secret", () => {
    const s = store();
    s.requestRunning(ALICE, spec(ALICE), 100);
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as { version: number; identities: Record<string, unknown>[] };
    expect(parsed.version).toBe(1);
    expect(parsed.identities).toHaveLength(1);
    expect(parsed.identities[0]).toMatchObject({
      identityId: ALICE,
      desired: "running",
      generation: 1,
      sandbox: sandboxName(ALICE),
      spec: { image: "omb-gateway@sha256:abc", edgePort: 8080 },
    });
    expect(raw).not.toMatch(/psk|token|secret|omb_/i);

    const reloaded = store().get(ALICE);
    expect(reloaded).toMatchObject({ desired: "running", generation: 1, sandbox: sandboxName(ALICE) });
    expect(reloaded?.spec).toEqual(spec(ALICE));
  });

  it("keeps the generation when the same wish is repeated and bumps it when the wish changes", () => {
    const s = store();
    s.requestRunning(ALICE, spec(ALICE), 100);
    s.requestRunning(ALICE, spec(ALICE, { edgePort: 8080 }), 200);
    expect(s.get(ALICE)?.generation).toBe(1);
    s.requestRunning(ALICE, spec(ALICE, { memoryMb: 512 }), 300);
    expect(s.get(ALICE)?.generation).toBe(2);
    s.requestStopped(ALICE, 400);
    expect(s.get(ALICE)).toMatchObject({ desired: "stopped", generation: 3 });
    s.requestStopped(ALICE, 500);
    expect(s.get(ALICE)?.generation).toBe(3);
    s.requestRunning(ALICE, spec(ALICE), 600);
    expect(s.get(ALICE)).toMatchObject({ desired: "running", generation: 4 });
  });

  it("refuses a file it cannot read as desired state instead of starting from an empty map", () => {
    writeFileSync(file, "{ not json");
    expect(() => store()).toThrow(DesiredStateError);
    writeFileSync(file, JSON.stringify({ version: 1, identities: [{ identityId: ALICE, desired: "maybe", generation: 1 }] }));
    expect(() => store()).toThrow(DesiredStateError);
    writeFileSync(file, JSON.stringify({ version: 1, identities: [{ identityId: ALICE, desired: "running", generation: 1, spec: { image: "", egress: {}, edgePort: 0 } }] }));
    expect(() => store()).toThrow(DesiredStateError);
  });

  it("refuses a spec that belongs to another identity or has no image", () => {
    const s = store();
    expect(() => s.requestRunning(ALICE, spec(BOB))).toThrow(/different identity/);
    expect(() => s.requestRunning(ALICE, spec(ALICE, { image: "  " }))).toThrow(/image/);
    expect(() => s.requestRunning(ALICE, spec(ALICE, { edgePort: 0 }))).toThrow(/edge port/);
  });
});

describe("Reconciler", () => {
  it("creates a missing sandbox once, then leaves a healthy one alone", async () => {
    const provider = new FakeSandboxProvider();
    let now = 10_000;
    const reconciler = new Reconciler({ provider, store: store(), clock: () => now });

    const first = await reconciler.desiredRunning(ALICE, spec(ALICE));
    expect(first).toMatchObject({ action: "created", state: "running", failures: 0, nextAttemptAt: null });
    expect(provider.names()).toEqual([sandboxName(ALICE)]);
    expect(ops(provider, sandboxName(ALICE))).toEqual(["inspect", "ensure"]);

    now = 15_000;
    const second = await reconciler.reconcileOnce();
    expect(second).toEqual([
      expect.objectContaining({ identityId: ALICE, action: "running", state: "running", failures: 0, nextAttemptAt: null }),
    ]);
    expect(ops(provider, sandboxName(ALICE))).toEqual(["inspect", "ensure", "inspect"]);
    expect(reconciler.store.get(ALICE)).toMatchObject({ edge: { host: "127.0.0.1", port: 8080 }, failures: 0, reconciledAt: 15_000 });
  });

  it("restarts a sandbox that crashed, on the same name", async () => {
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({ provider, store: store() });
    await reconciler.desiredRunning(ALICE, spec(ALICE));
    provider.crash(sandboxName(ALICE));

    const [entry] = await reconciler.reconcileOnce();
    expect(entry).toMatchObject({ action: "started", state: "running", failures: 0 });
    expect(provider.names()).toEqual([sandboxName(ALICE)]);
    expect((await provider.inspect(sandboxName(ALICE))).state).toBe("running");
  });

  it("backs off exponentially when creation keeps failing, then recovers when the runtime does", async () => {
    const provider = new FakeSandboxProvider({ failCreate: "boot failed" });
    let now = 10_000;
    const reconciler = new Reconciler({ provider, store: store(), clock: () => now, baseDelayMs: 1_000, maxDelayMs: 8_000 });

    const first = await reconciler.desiredRunning(ALICE, spec(ALICE));
    expect(first).toMatchObject({ action: "failed", state: "failed", failures: 1, nextAttemptAt: 11_000, error: "boot failed" });
    const afterFirst = provider.calls.length;

    now = 10_500;
    const waiting = await reconciler.reconcileOnce();
    expect(waiting[0]).toMatchObject({ action: "backoff", failures: 1, nextAttemptAt: 11_000, error: "boot failed" });
    expect(provider.calls.length).toBe(afterFirst);

    now = 11_000;
    const second = await reconciler.reconcileOnce();
    expect(second[0]).toMatchObject({ action: "failed", failures: 2, nextAttemptAt: 13_000 });

    now = 12_999;
    expect((await reconciler.reconcileOnce())[0]).toMatchObject({ action: "backoff", failures: 2 });

    now = 13_000;
    const third = await reconciler.reconcileOnce();
    expect(third[0]).toMatchObject({ action: "failed", failures: 3, nextAttemptAt: 17_000 });

    now = 17_000;
    provider.clearFailures();
    const recovered = await reconciler.reconcileOnce();
    expect(recovered[0]).toMatchObject({ action: "recreated", state: "running", failures: 0, nextAttemptAt: null });
    expect(reconciler.store.get(ALICE)?.lastError).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8")).identities[0]).toMatchObject({ failures: 0, nextAttemptAt: 0 });
  });

  it("treats a restart that fails as a failure too, and recreates once the start works again", async () => {
    const provider = new FakeSandboxProvider({ failStart: "start refused" });
    let now = 1_000;
    const reconciler = new Reconciler({ provider, store: store(), clock: () => now, baseDelayMs: 1_000 });
    await reconciler.desiredRunning(ALICE, spec(ALICE));

    provider.crash(sandboxName(ALICE));
    const failed = await reconciler.reconcileOnce();
    expect(failed[0]).toMatchObject({ action: "failed", state: "failed", failures: 1, error: "start refused", nextAttemptAt: 2_000 });

    now = 2_000;
    provider.clearFailures();
    const recovered = await reconciler.reconcileOnce();
    expect(recovered[0]).toMatchObject({ action: "recreated", state: "running", failures: 0 });
  });

  it("removes a revoked identity, leaves the others running, and never brings it back — even after a restart", async () => {
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({ provider, store: store() });
    await reconciler.desiredRunning(ALICE, spec(ALICE, { edgePort: 8081 }));
    await reconciler.desiredRunning(BOB, spec(BOB, { edgePort: 8082 }));
    const alice = sandboxName(ALICE);

    const revoked = await reconciler.revoke(ALICE);
    expect(revoked).toMatchObject({ action: "removed", state: "missing", failures: 0 });
    expect(provider.names()).toEqual([sandboxName(BOB)]);
    expect((await provider.inspect(sandboxName(BOB))).state).toBe("running");
    const afterRevoke = ops(provider, alice);
    expect(afterRevoke.at(-1)).toBe("remove");

    const again = await reconciler.reconcileOnce();
    expect(again.find((entry) => entry.identityId === ALICE)).toMatchObject({ action: "none", desired: "revoked", state: "missing" });
    expect(ops(provider, alice)).toEqual(afterRevoke);

    // A controller restart reads the same file: the revoked row is still there and still means "never again".
    const restarted = new Reconciler({ provider, store: store(), clock: () => 50_000 });
    const afterRestart = await restarted.reconcileOnce();
    expect(afterRestart.find((entry) => entry.identityId === ALICE)).toMatchObject({ action: "none", desired: "revoked" });
    expect(provider.names()).toEqual([sandboxName(BOB)]);
    expect(ops(provider, alice)).toEqual(afterRevoke);
  });

  it("stops an identity that was asked to stop, does not start it again, and resumes it only when asked", async () => {
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({ provider, store: store() });
    await reconciler.desiredRunning(ALICE, spec(ALICE));
    const name = sandboxName(ALICE);

    const stopped = await reconciler.desiredStopped(ALICE);
    expect(stopped).toMatchObject({ action: "stopped", state: "stopped", desired: "stopped", failures: 0 });
    expect((await provider.inspect(name)).state).toBe("stopped");
    const afterStop = ops(provider, name);

    const idle = await reconciler.reconcileOnce();
    expect(idle[0]).toMatchObject({ action: "none", state: "stopped" });
    // Only a look: no ensure, start or stop was issued for an identity that should stay down.
    expect(ops(provider, name)).toEqual([...afterStop, "inspect"]);

    const resumed = await reconciler.desiredRunning(ALICE, spec(ALICE));
    expect(resumed).toMatchObject({ action: "started", state: "running", generation: 3 });
    expect((await provider.inspect(name)).state).toBe("running");
  });

  it("replaces a VM that is up but never published its edge port", async () => {
    const provider = new FakeSandboxProvider({ omitEdgePort: true });
    let now = 1_000;
    const reconciler = new Reconciler({ provider, store: store(), clock: () => now, baseDelayMs: 1_000 });
    const name = sandboxName(ALICE);

    const first = await reconciler.desiredRunning(ALICE, spec(ALICE));
    expect(first).toMatchObject({ action: "failed", state: "running", failures: 1, error: "edge port not published" });

    now = 2_000;
    const second = await reconciler.reconcileOnce();
    expect(second[0]).toMatchObject({ action: "failed", state: "missing", failures: 2, error: "edge port not published" });
    expect(ops(provider, name)).toContain("remove");

    now = 4_000;
    const third = await reconciler.reconcileOnce();
    expect(third[0]).toMatchObject({ action: "failed", failures: 3 });
    expect(ops(provider, name).filter((op) => op === "ensure")).toHaveLength(2);
  });

  it("starts exactly one sandbox when two reconcile passes overlap", async () => {
    const provider = new FakeSandboxProvider({ createDelayMs: 30 });
    const reconciler = new Reconciler({ provider, store: store() });
    reconciler.store.requestRunning(ALICE, spec(ALICE));

    const [a, b] = await Promise.all([reconciler.reconcileOnce(), reconciler.reconcileOnce()]);
    expect([a[0].action, b[0].action].sort()).toEqual(["created", "running"]);
    expect(ops(provider, sandboxName(ALICE)).filter((op) => op === "ensure")).toHaveLength(1);
    expect(provider.names()).toEqual([sandboxName(ALICE)]);
  });

  it("does not let a pass that started before a revoke record success after it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new FakeSandboxProvider({ createDelayMs: 10, delay: () => gate });
    const reconciler = new Reconciler({ provider, store: store() });

    const creating = reconciler.desiredRunning(ALICE, spec(ALICE));
    await waitFor(() => provider.calls.some((call) => call.op === "ensure"));
    const revoking = reconciler.revoke(ALICE);
    release();

    const [created, removed] = await Promise.all([creating, revoking]);
    expect(created.action).toBe("superseded");
    expect(removed).toMatchObject({ action: "removed", desired: "revoked", state: "missing" });
    expect(provider.names()).toEqual([]);
    expect(reconciler.store.get(ALICE)).toMatchObject({ desired: "revoked", removed: true, edge: null, failures: 0 });
  });

  it("records a running wish without a spec as a failure instead of crashing the pass", async () => {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        identities: [{ identityId: ALICE, desired: "running", generation: 1, failures: 0, nextAttemptAt: 0, removed: false }],
      }),
    );
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({ provider, store: store(), clock: () => 5_000 });
    const [entry] = await reconciler.reconcileOnce();
    expect(entry).toMatchObject({ action: "failed", failures: 1, nextAttemptAt: 6_000, error: "no sandbox spec recorded for this identity" });
    expect(provider.calls).toEqual([]);
  });

  it("recovers a crashed sandbox from the loop alone, with nobody calling reconcile", async () => {
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({ provider, store: store() });
    const name = sandboxName(ALICE);
    reconciler.store.requestRunning(ALICE, spec(ALICE));
    reconciler.startLoop(15);
    try {
      await waitFor(() => reconciler.store.get(ALICE)?.edge !== null);
      provider.crash(name, "killed from outside");
      await waitFor(() => provider.calls.filter((call) => call.name === name && call.op === "start").length === 1);
      await waitFor(() => provider.calls.filter((call) => call.name === name && call.op === "inspect").length >= 3);
      expect((await provider.inspect(name)).state).toBe("running");
      // One ensure created it; the second is the restart on the same name after the crash.
      const ensureCount = provider.calls.filter((call) => call.name === name && call.op === "ensure").length;
      expect(ensureCount).toBe(2);
    } finally {
      reconciler.stopLoop();
    }
  });
});
