// GW-405 live check: the reconcile loop against the real microsandbox runtime on this host. Opt-in, because it boots
// real VMs: `OMB_SANDBOX_INTEGRATION=1 node node_modules/vitest/vitest.mjs run companion/test/gateway/sandbox`.
//
// It starts two throwaway identities, kills one VM from outside, waits for the loop to bring it back with no call from
// the test, revokes it and checks the other is untouched. The default suite never imports this file's side effects:
// `RUN` is false there and nothing in the block below is registered.
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MicrosandboxProvider, msbRunner } from "../../../src/gateway/microsandbox.ts";
import { DesiredStateStore, Reconciler } from "../../../src/gateway/reconcile.ts";
import { sandboxName, type SandboxSpec } from "../../../src/gateway/sandbox.ts";

const RUN = process.env.OMB_SANDBOX_INTEGRATION === "1";
const MSB = process.env.OMB_MSB_PATH ?? "msb";
// The fully qualified reference already in the runtime's cache: a short name makes `msb` go to Docker Hub, which is
// unreachable from this host (see docs/verification/microsandbox-probe.md, "Still open" 5).
const IMAGE = process.env.OMB_GATEWAY_TEST_IMAGE ?? "docker.m.daocloud.io/library/node:24-alpine";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe.runIf(RUN)("reconcile on the real microsandbox runtime (GW-405)", () => {
  it(
    "creates two identities, restarts a killed VM from the loop alone, and revokes only one",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "omb-gw-live-"));
      const runner = msbRunner(MSB);
      const provider = new MicrosandboxProvider({ runner, timeoutMs: 120_000 });
      const events: Record<string, unknown>[] = [];
      const reconciler = new Reconciler({
        provider,
        store: new DesiredStateStore(join(dir, "gateway-desired.json")),
        log: (event, fields = {}) => events.push({ event, ...fields }),
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
      });
      const alice = `live-alice-${randomUUID().slice(0, 8)}`;
      const bob = `live-bob-${randomUUID().slice(0, 8)}`;
      const portA = 20_000 + randomInt(0, 10_000);
      const portB = 31_000 + randomInt(0, 10_000);
      const spec = (identityId: string, edgePort: number): SandboxSpec => ({
        identityId,
        image: IMAGE,
        egress: { host: "127.0.0.1", port: 8810 },
        edgePort,
      });
      const inspectRaw = async (name: string): Promise<string> => {
        const result = await runner.run(["inspect", name, "--format", "json"], 30_000);
        return result.code === 0 ? `status=${(JSON.parse(result.stdout) as { status?: string }).status}` : "missing";
      };

      try {
        // 1. Two identities, two VMs, each with its own published loopback edge port.
        const a = await reconciler.desiredRunning(alice, spec(alice, portA));
        const b = await reconciler.desiredRunning(bob, spec(bob, portB));
        console.log(`[gw405] alice ${JSON.stringify(a)} raw=${await inspectRaw(sandboxName(alice))}`);
        console.log(`[gw405] bob ${JSON.stringify(b)} raw=${await inspectRaw(sandboxName(bob))}`);
        expect(a).toMatchObject({ action: "created", state: "running", failures: 0 });
        expect(b).toMatchObject({ action: "created", state: "running", failures: 0 });
        expect(await provider.inspect(sandboxName(alice))).toMatchObject({ state: "running", edge: { host: "127.0.0.1", port: portA } });
        expect(await provider.inspect(sandboxName(bob))).toMatchObject({ state: "running", edge: { host: "127.0.0.1", port: portB } });

        // 2. Kill alice's VM from outside, as a crash would. Nobody calls reconcile: the loop is the only actor.
        const stopped = await runner.run(["stop", sandboxName(alice)], 60_000);
        expect(stopped.code).toBe(0);
        expect(await inspectRaw(sandboxName(alice))).toBe("status=Stopped");
        const killedAt = Date.now();
        reconciler.startLoop(250);
        let recoveredAt = 0;
        while (Date.now() - killedAt < 30_000) {
          if ((await provider.inspect(sandboxName(alice))).state === "running") {
            recoveredAt = Date.now();
            break;
          }
          await sleep(100);
        }
        reconciler.stopLoop();
        console.log(`[gw405] recovery: ${recoveredAt === 0 ? "not within 30s" : `${recoveredAt - killedAt} ms after the kill`} raw=${await inspectRaw(sandboxName(alice))}`);
        expect(recoveredAt).toBeGreaterThan(0);
        const restarted = events.filter((e) => e.event === "reconcile" && e.identityId === alice && e.action === "started");
        expect(restarted.length).toBeGreaterThanOrEqual(1);
        expect(await provider.inspect(sandboxName(alice))).toMatchObject({ state: "running", edge: { host: "127.0.0.1", port: portA } });
        expect(await provider.inspect(sandboxName(bob))).toMatchObject({ state: "running", edge: { host: "127.0.0.1", port: portB } });

        // 3. Revoke alice: her VM goes, bob's keeps running, and later passes do not bring alice back.
        const revoked = await reconciler.revoke(alice);
        console.log(`[gw405] revoke alice ${JSON.stringify(revoked)} raw=${await inspectRaw(sandboxName(alice))}`);
        expect(revoked).toMatchObject({ action: "removed", desired: "revoked", state: "missing" });
        expect(await inspectRaw(sandboxName(alice))).toBe("missing");
        expect(await provider.inspect(sandboxName(bob))).toMatchObject({ state: "running" });

        const beforeIdle = events.length;
        reconciler.startLoop(200);
        await sleep(900);
        reconciler.stopLoop();
        const afterRevoke = events.slice(beforeIdle).filter((e) => e.event === "reconcile" && e.identityId === alice);
        console.log(`[gw405] idle passes after revoke: ${JSON.stringify(afterRevoke)}`);
        expect(afterRevoke.length).toBeGreaterThanOrEqual(1);
        expect(afterRevoke.every((e) => e.action === "none")).toBe(true);
        expect(await inspectRaw(sandboxName(alice))).toBe("missing");
        expect(await provider.inspect(sandboxName(bob))).toMatchObject({ state: "running" });

        // 4. No secret in anything the loop logged.
        const logged = JSON.stringify(events);
        console.log(`[gw405] events=${events.length} bytes=${logged.length}`);
        expect(logged).not.toMatch(/psk|omb_0|token/i);
      } finally {
        reconciler.stopLoop();
        await reconciler.revoke(alice).catch(() => undefined);
        await reconciler.revoke(bob).catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      }
      expect(await inspectRaw(sandboxName(alice))).toBe("missing");
      expect(await inspectRaw(sandboxName(bob))).toBe("missing");
    },
    240_000,
  );
});
