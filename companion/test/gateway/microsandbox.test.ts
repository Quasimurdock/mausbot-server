// GW-404: the real provider's decisions are asserted on argv and on parsed runtime output, so this file runs anywhere
// `node` runs. The live path (a VM actually booting) is GW-003's probe and GW-406's acceptance, not a unit test.
import { describe, expect, it } from "vitest";

import {
  createArgs,
  edgeFromInspect,
  mapState,
  MicrosandboxProvider,
  type CommandResult,
  type CommandRunner,
} from "../../src/gateway/microsandbox.ts";
import { GATEWAY_CONFIG_PATH, type EnrollmentBundle } from "../../src/gateway/inject.ts";
import { sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId: "id-alice",
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

/** A runner that answers from a script and records every argv it was given. */
function scripted(answers: CommandResult[]): CommandRunner & { seen: string[][] } {
  const seen: string[][] = [];
  return {
    seen,
    async run(argv) {
      seen.push([...argv]);
      const next = answers.shift();
      return next ?? { code: 0, stdout: "", stderr: "" };
    },
  };
}

const inspectJson = (status: string, ports: { guest: number; host: number; bind?: string }[] = []) =>
  JSON.stringify({
    name: "omb-gw-1",
    status,
    active_config: {
      network: {
        enabled: true,
        ports: ports.map((p) => ({
          guest_port: p.guest,
          host_port: p.host,
          host_bind: p.bind ?? "127.0.0.1",
          protocol: "tcp",
        })),
      },
    },
  });

describe("createArgs", () => {
  it("pins the name, denies by default, allows one target and publishes loopback only", () => {
    const args = createArgs(spec({ cpus: 2, memoryMb: 512 }));
    expect(args.slice(0, 2)).toEqual(["create", "omb-gateway@sha256:abc"]);
    expect(args).toContain("--no-net");
    expect(args[args.indexOf("--name") + 1]).toBe(sandboxName("id-alice"));
    expect(args[args.indexOf("--label") + 1]).toBe("omb-identity=id-alice");
    expect(args.filter((a) => a === "--net-rule")).toHaveLength(1);
    expect(args[args.indexOf("--net-rule") + 1]).toBe("allow@10.1.53.108:tcp:8810");
    expect(args[args.indexOf("-p") + 1]).toBe("127.0.0.1:8080:8080");
    expect(args[args.indexOf("-c") + 1]).toBe("2");
    expect(args[args.indexOf("-m") + 1]).toBe("512M");
  });

  it("never carries an allow-all or private rule", () => {
    const joined = createArgs(spec()).join(" ");
    expect(joined).not.toContain("allow@private");
    expect(joined).not.toContain("allow@public");
    expect(joined).toContain("--no-net");
  });

  it("applies the GW-702 default limits when the spec does not set them", () => {
    const args = createArgs(spec());
    expect(args[args.indexOf("-c") + 1]).toBe("1");
    expect(args[args.indexOf("-m") + 1]).toBe("512M");
    expect(args[args.indexOf("--root-disk") + 1]).toBe("2048M");
    expect(args[args.indexOf("--max-tcp-connections") + 1]).toBe("128");
    expect(args[args.indexOf("--net-egress-bandwidth") + 1]).toBe("10000K");
    expect(args[args.indexOf("--net-ingress-bandwidth") + 1]).toBe("10000K");
  });
});

describe("mapState", () => {
  it("maps the runtime's words onto the four states", () => {
    expect(mapState("Running")).toBe("running");
    expect(mapState("Stopped")).toBe("stopped");
    expect(mapState("Paused")).toBe("stopped");
    expect(mapState("Starting")).toBe("starting");
    expect(mapState("Failed")).toBe("failed");
    expect(mapState("crashed")).toBe("failed");
    expect(mapState(undefined)).toBe("missing");
  });
});

describe("edgeFromInspect", () => {
  it("returns the mapping for the guest port it asked for", () => {
    const json = JSON.parse(inspectJson("Running", [{ guest: 8080, host: 9000 }]));
    expect(edgeFromInspect(json, 8080)).toEqual({ host: "127.0.0.1", port: 9000 });
  });

  it("returns null when the port is absent or not tcp", () => {
    const json = JSON.parse(inspectJson("Running", [{ guest: 9999, host: 9000 }]));
    expect(edgeFromInspect(json, 8080)).toBeNull();
    expect(edgeFromInspect({}, 8080)).toBeNull();
  });
});

describe("MicrosandboxProvider", () => {
  it("adopts a running sandbox without mutating anything", async () => {
    const runner = scripted([
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 9101 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(info.edge).toEqual({ host: "127.0.0.1", port: 9101 });
    expect(runner.seen).toEqual([["inspect", sandboxName("id-alice"), "--format", "json"]]);
  });

  it("creates when missing, then reads the port back", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "error: sandbox not found" },
      { code: 0, stdout: "omb-gw-abc\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(runner.seen[1][0]).toBe("create");
    expect(runner.seen[1]).toContain("--no-net");
  });

  it("starts a stopped sandbox instead of creating a second", async () => {
    const runner = scripted([
      { code: 0, stdout: inspectJson("Stopped", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 0, stdout: "started\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(runner.seen.map((argv) => argv[0])).toEqual(["inspect", "start", "inspect"]);
  });

  it("replaces a failed sandbox rather than starting it again", async () => {
    const runner = scripted([
      { code: 0, stdout: inspectJson("Failed"), stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "created\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(runner.seen.map((argv) => argv[0])).toEqual(["inspect", "stop", "rm", "create", "inspect"]);
  });

  it("reports an unavailable runtime as failed, with the reason and no secret", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "" },
      { code: 127, stdout: "", stderr: "", spawnError: "spawn msb ENOENT" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("failed");
    expect(info.detail).toBe("msb unavailable: spawn msb ENOENT");
  });

  it("turns a create failure into one readable line", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "" },
      { code: 125, stdout: "", stderr: "error: image pull failed\n  → check the registry\n" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("failed");
    expect(info.detail).toBe("error: image pull failed");
  });

  it("reports a running sandbox with no published port honestly", async () => {
    const runner = scripted([
      { code: 0, stdout: inspectJson("Running"), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(info.edge).toBeNull();
    expect(info.detail).toBe("edge port not published");
  });

  it("treats unreadable inspect output as failed, not as a healthy VM", async () => {
    const runner = scripted([{ code: 0, stdout: "not json", stderr: "" }]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.inspect(sandboxName("id-alice"));
    expect(info.state).toBe("failed");
    expect(info.detail).toBe("unreadable msb inspect output");
  });

  it("stops before removing, so a revoked identity does not keep running", async () => {
    const runner = scripted([]);
    const provider = new MicrosandboxProvider({ runner });
    await provider.remove(sandboxName("id-alice"));
    expect(runner.seen.map((argv) => argv[0])).toEqual(["stop", "rm"]);
  });

  it("passes the guest port through when the caller knows it", async () => {
    const runner = scripted([
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 9500 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner });
    const info = await provider.inspect(sandboxName("id-alice"), 8080);
    expect(info.edge).toEqual({ host: "127.0.0.1", port: 9500 });
  });
});

function testBundle(identityId: string): EnrollmentBundle {
  const remoteStatic = Buffer.alloc(65);
  remoteStatic[0] = 0x04;
  remoteStatic[64] = 0x07;
  return {
    v: 1,
    identityId,
    deviceId: `dev_${identityId}`,
    hostUrl: "ws://127.0.0.1:1/v1/e2e",
    remoteStatic: remoteStatic.toString("base64url"),
    psk: Buffer.alloc(32, 0xab).toString("base64url"),
    token: "omb_gw402_provider_fake_token",
  };
}

function secretForms(bundle: EnrollmentBundle): string[] {
  const pskBytes = Buffer.from(String(bundle.psk), "base64url");
  return [
    String(bundle.psk),
    pskBytes.toString("base64"),
    pskBytes.toString("hex"),
    String(bundle.remoteStatic),
    String(bundle.token),
    "omb_",
  ];
}

describe("MicrosandboxProvider enrollment seam", () => {
  it("injects the bundle and starts the gateway after creating a sandbox", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "error: sandbox not found" },
      { code: 0, stdout: "omb-gw-x\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "job_1\n", stderr: "" },
    ]);
    const requested: string[] = [];
    const bundle = testBundle("id-alice");
    const provider = new MicrosandboxProvider({
      runner,
      bundleProvider: async (identityId) => {
        requested.push(identityId);
        return bundle;
      },
    });
    const info = await provider.ensure(spec());

    expect(info.state).toBe("running");
    expect(requested).toEqual(["id-alice"]);
    expect(runner.seen.map((argv) => argv[0])).toEqual(["inspect", "create", "inspect", "copy", "exec", "exec", "exec"]);
    expect(runner.seen[4]).toEqual(["exec", "-u", "0", sandboxName("id-alice"), "--", "chown", "node:node", GATEWAY_CONFIG_PATH]);
    expect(runner.seen[5]).toEqual(["exec", "-u", "0", sandboxName("id-alice"), "--", "chmod", "0600", GATEWAY_CONFIG_PATH]);
    expect(runner.seen[6]).toEqual([
      "exec",
      "-d",
      "-u",
      "node",
      "-e",
      `OMB_GATEWAY_CONFIG_FILE=${GATEWAY_CONFIG_PATH}`,
      sandboxName("id-alice"),
      "--",
      "node",
      "/app/companion/src/gateway/main.ts",
    ]);
    const argvText = JSON.stringify(runner.seen);
    for (const form of secretForms(bundle)) expect(argvText).not.toContain(form);
  }, 20_000);

  it("re-injects after a stopped sandbox is started again", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "error: sandbox not found" },
      { code: 0, stdout: "created\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "job_create\n", stderr: "" },
      { code: 0, stdout: inspectJson("Stopped", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 0, stdout: "started\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "job_restart\n", stderr: "" },
    ]);
    const bundle = testBundle("id-alice");
    const provider = new MicrosandboxProvider({ runner, bundleProvider: async () => bundle });

    await provider.ensure(spec());
    await provider.ensure(spec());

    expect(runner.seen.filter((argv) => argv[0] === "copy")).toHaveLength(2);
    expect(runner.seen.filter((argv) => argv[0] === "start")).toHaveLength(1);
    expect(runner.seen.filter((argv) => argv.includes("-d"))).toHaveLength(2);
    const argvText = JSON.stringify(runner.seen);
    for (const form of secretForms(bundle)) expect(argvText).not.toContain(form);
  }, 20_000);

  it("does not inject when the bundle provider returns null", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "error: sandbox not found" },
      { code: 0, stdout: "created\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
    ]);
    const provider = new MicrosandboxProvider({ runner, bundleProvider: async () => null });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(runner.seen.map((argv) => argv[0])).toEqual(["inspect", "create", "inspect"]);
  });

  it("stops the sandbox and reports failed when enrollment injection fails", async () => {
    const runner = scripted([
      { code: 1, stdout: "", stderr: "error: sandbox not found" },
      { code: 0, stdout: "created\n", stderr: "" },
      { code: 0, stdout: inspectJson("Running", [{ guest: 8080, host: 8080 }]), stderr: "" },
      { code: 1, stdout: "", stderr: "error: copy failed\n" },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
    ]);
    const bundle = testBundle("id-alice");
    const provider = new MicrosandboxProvider({ runner, bundleProvider: async () => bundle });
    const info = await provider.ensure(spec());

    expect(info.state).toBe("failed");
    expect(info.edge).toBeNull();
    expect(info.detail).toContain("enrollment injection failed");
    expect(info.detail).toContain("copy failed");
    expect(runner.seen[runner.seen.length - 1]).toEqual(["stop", sandboxName("id-alice")]);
    for (const form of secretForms(bundle)) {
      expect(JSON.stringify(runner.seen)).not.toContain(form);
      expect(String(info.detail)).not.toContain(form);
    }
  }, 20_000);
});
