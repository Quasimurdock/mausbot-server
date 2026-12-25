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

  it("omits resource flags when they are not set", () => {
    const args = createArgs(spec());
    expect(args).not.toContain("-c");
    expect(args).not.toContain("-m");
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
