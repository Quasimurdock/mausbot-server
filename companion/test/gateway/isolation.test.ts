// GW-702: one identity saturated by its own limits leaves every other identity's health check passing, and an
// over-limit operation is a typed SandboxLimitError rather than a crash. Fake provider and fake clock only.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { b64u } from "../../src/e2e/credentials.ts";
import { parseConfig } from "../../src/gateway/config.ts";
import { listenHealth, type ListeningHealthServer } from "../../src/gateway/health.ts";
import {
  DEFAULT_SANDBOX_LIMITS,
  resolveSandboxLimits,
  SandboxLimitError,
  type SandboxLimits,
} from "../../src/gateway/limits.ts";
import {
  createArgs,
  MicrosandboxProvider,
  type CommandResult,
  type CommandRunner,
} from "../../src/gateway/microsandbox.ts";
import { DesiredStateStore, Reconciler } from "../../src/gateway/reconcile.ts";
import { FakeSandboxProvider, sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";
import { initialStatus } from "../../src/gateway/status.ts";

const ALICE = "id-alice";
const BOB = "id-bob";

const spec = (identityId: string, over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

function expectLimitError(get: () => unknown, code: string, resource: keyof SandboxLimits): SandboxLimitError {
  let caught: unknown;
  try {
    get();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SandboxLimitError);
  expect(caught).toMatchObject({ code, resource });
  return caught as SandboxLimitError;
}

const dirs: string[] = [];
const healthServers: ListeningHealthServer[] = [];

afterEach(async () => {
  for (const server of healthServers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("per-sandbox limits", () => {
  it("gives every ensured sandbox the declared limits, falling back to the defaults", async () => {
    const provider = new FakeSandboxProvider();
    await provider.ensure(spec(ALICE));
    expect(provider.limitsOf(sandboxName(ALICE))).toEqual(DEFAULT_SANDBOX_LIMITS);

    const declared = resolveSandboxLimits({
      cpus: 2,
      memoryMb: 1024,
      diskMb: 4096,
      maxConnections: 4,
      bandwidthKbps: 2_000,
    });
    await provider.ensure(spec(BOB, { limits: declared }));
    expect(provider.limitsOf(sandboxName(BOB))).toEqual(declared);
    expect(provider.limitsOf("omb-gw-000000000000")).toBeNull();
  });

  it("refuses an invalid limit with a typed error instead of crashing inside ensure", async () => {
    const provider = new FakeSandboxProvider();
    await expect(
      provider.ensure(spec(ALICE, { limits: { ...DEFAULT_SANDBOX_LIMITS, maxConnections: 0 } })),
    ).rejects.toBeInstanceOf(SandboxLimitError);
  });
});

describe("noisy-neighbour isolation", () => {
  it("fails only the saturated identity's over-limit operations with typed errors", async () => {
    const provider = new FakeSandboxProvider();
    const alice = sandboxName(ALICE);
    await provider.ensure(spec(ALICE));
    provider.saturate(alice);
    expect(provider.health(alice)).toMatchObject({ state: "running", ok: true, saturated: true });

    const connection = expectLimitError(() => provider.connect(alice), "connections_exhausted", "maxConnections");
    expect(connection).toMatchObject({
      limit: DEFAULT_SANDBOX_LIMITS.maxConnections,
      demand: DEFAULT_SANDBOX_LIMITS.maxConnections + 1,
    });
    expectLimitError(() => provider.useBandwidth(alice, 1), "bandwidth_exhausted", "bandwidthKbps");
    expectLimitError(() => provider.useResources(alice, { cpus: 1 }), "cpu_exhausted", "cpus");
    expectLimitError(() => provider.useResources(alice, { memoryMb: 1 }), "memory_exhausted", "memoryMb");
    expectLimitError(() => provider.useResources(alice, { diskMb: 1 }), "disk_exhausted", "diskMb");
  });

  it("leaves another identity's health and full headroom untouched while one is saturated", async () => {
    const provider = new FakeSandboxProvider();
    const alice = sandboxName(ALICE);
    const bob = sandboxName(BOB);
    await provider.ensure(spec(ALICE));
    await provider.ensure(spec(BOB));
    provider.saturate(alice);

    expect(provider.usage(bob)).toEqual({ connections: 0, bandwidthKbps: 0, cpus: 0, memoryMb: 0, diskMb: 0 });
    expect(provider.health(bob)).toEqual({ name: bob, state: "running", ok: true, saturated: false });

    expect(provider.connect(bob)).toBe(1);
    provider.useBandwidth(bob, DEFAULT_SANDBOX_LIMITS.bandwidthKbps);
    provider.useResources(bob, {
      cpus: DEFAULT_SANDBOX_LIMITS.cpus,
      memoryMb: DEFAULT_SANDBOX_LIMITS.memoryMb,
      diskMb: DEFAULT_SANDBOX_LIMITS.diskMb,
    });
    expect((await provider.inspect(bob)).state).toBe("running");
    expect((await provider.inspect(alice)).state).toBe("running");
    expect(provider.health(alice).saturated).toBe(true);
  });

  it("answers another identity's /healthz while one identity's sandbox is saturated", async () => {
    const provider = new FakeSandboxProvider();
    await provider.ensure(spec("web-alice"));
    await provider.ensure(spec("web-bob"));
    provider.saturate(sandboxName("web-alice"));

    const baseFor = async (identityId: string): Promise<string> => {
      const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spki = publicKey.export({ format: "der", type: "spki" });
      const config = parseConfig({
        v: 1,
        identityId,
        deviceId: `dev_${identityId}`,
        hostUrl: "ws://127.0.0.1:8810/v1/e2e",
        remoteStatic: b64u(new Uint8Array(spki.subarray(spki.length - 65))),
        psk: b64u(randomBytes(32)),
        health: { host: "127.0.0.1", port: 0 },
      });
      const listening = await listenHealth({ config, status: () => initialStatus(0), now: () => 1_000 });
      healthServers.push(listening);
      return `http://127.0.0.1:${listening.port}`;
    };

    const bobBase = await baseFor("web-bob");
    const response = await fetch(`${bobBase}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok\n");

    // The saturated identity's gateway process is still alive: saturation is a limit, not a crash.
    const aliceBase = await baseFor("web-alice");
    expect((await fetch(`${aliceBase}/healthz`)).status).toBe(200);
  });

  it("reconciles a healthy neighbour while the other sandbox is saturated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-gw-702-iso-"));
    dirs.push(dir);
    const provider = new FakeSandboxProvider();
    const reconciler = new Reconciler({
      provider,
      store: new DesiredStateStore(join(dir, "gateway-desired.json")),
      clock: () => 10_000,
    });
    await reconciler.desiredRunning(ALICE, spec(ALICE, { limits: resolveSandboxLimits({ maxConnections: 8 }) }));
    await reconciler.desiredRunning(BOB, spec(BOB));

    const alice = sandboxName(ALICE);
    provider.saturate(alice);
    const entries = await reconciler.reconcileOnce();
    expect(entries.find((entry) => entry.identityId === BOB)).toMatchObject({
      action: "running",
      state: "running",
      failures: 0,
    });
    expect(provider.health(sandboxName(BOB))).toMatchObject({ ok: true, state: "running" });
    expect(provider.limitsOf(alice)?.maxConnections).toBe(8);
    expect(() => provider.connect(alice)).toThrow(SandboxLimitError);
  });
});

describe("msb argv carries the limits", () => {
  it("maps the declared limits onto the runtime's resource flags", () => {
    const limits = resolveSandboxLimits({
      cpus: 2,
      memoryMb: 1024,
      diskMb: 4096,
      maxConnections: 64,
      bandwidthKbps: 2_000,
    });
    const args = createArgs(spec(ALICE, { limits }));
    expect(args[args.indexOf("-c") + 1]).toBe("2");
    expect(args[args.indexOf("-m") + 1]).toBe("1024M");
    expect(args[args.indexOf("--root-disk") + 1]).toBe("4096M");
    expect(args[args.indexOf("--max-tcp-connections") + 1]).toBe("64");
    expect(args[args.indexOf("--net-egress-bandwidth") + 1]).toBe("2000K");
    expect(args[args.indexOf("--net-ingress-bandwidth") + 1]).toBe("2000K");
  });

  it("resolves the defaults on ensure so a created sandbox is never unlimited", async () => {
    const inspectRunning = JSON.stringify({
      status: "Running",
      active_config: {
        network: {
          ports: [{ guest_port: 8080, host_port: 8080, host_bind: "127.0.0.1", protocol: "tcp" }],
        },
      },
    });
    const answers: CommandResult[] = [
      { code: 1, stdout: "", stderr: "not found" },
      { code: 0, stdout: "created\n", stderr: "" },
      { code: 0, stdout: inspectRunning, stderr: "" },
    ];
    const seen: string[][] = [];
    const runner: CommandRunner = {
      async run(argv) {
        seen.push([...argv]);
        return answers.shift() ?? { code: 0, stdout: "", stderr: "" };
      },
    };
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec(ALICE));
    expect(info.state).toBe("running");
    const create = seen.find((argv) => argv[0] === "create");
    expect(create).toBeDefined();
    if (!create) return;
    expect(create[create.indexOf("-c") + 1]).toBe(String(DEFAULT_SANDBOX_LIMITS.cpus));
    expect(create[create.indexOf("-m") + 1]).toBe(`${DEFAULT_SANDBOX_LIMITS.memoryMb}M`);
    expect(create[create.indexOf("--root-disk") + 1]).toBe(`${DEFAULT_SANDBOX_LIMITS.diskMb}M`);
    expect(create[create.indexOf("--max-tcp-connections") + 1]).toBe(String(DEFAULT_SANDBOX_LIMITS.maxConnections));
    expect(create[create.indexOf("--net-egress-bandwidth") + 1]).toBe(`${DEFAULT_SANDBOX_LIMITS.bandwidthKbps}K`);
  });
});