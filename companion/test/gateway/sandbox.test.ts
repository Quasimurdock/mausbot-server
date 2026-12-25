// GW-403: the provider seam behaves the way the controller assumes, with no hypervisor and no `msb` involved.
import { describe, expect, it } from "vitest";

import {
  egressRules,
  FakeSandboxProvider,
  sandboxName,
  type SandboxSpec,
  type SandboxState,
} from "../../src/gateway/sandbox.ts";

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  identityId: "id-alice",
  image: "omb-gateway@sha256:abc",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort: 8080,
  ...over,
});

describe("sandbox naming", () => {
  it("is stable, per identity, and carries no identity text", () => {
    const name = sandboxName("id-alice");
    expect(name).toBe(sandboxName("id-alice"));
    expect(name).not.toBe(sandboxName("id-bob"));
    expect(name).toMatch(/^omb-gw-[0-9a-f]{12}$/);
    expect(name).not.toContain("alice");
  });

  it("keeps a hostile identity id out of the name", () => {
    expect(sandboxName("--name evil; rm -rf /")).toMatch(/^omb-gw-[0-9a-f]{12}$/);
  });
});

describe("egress rules", () => {
  it("allows exactly one literal target and nothing else", () => {
    expect(egressRules(spec())).toEqual(["allow@10.1.53.108:tcp:8810"]);
  });

  it("adds dns only when the target is a name", () => {
    expect(egressRules(spec({ egress: { host: "host.example.com", port: 8810 } }))).toEqual([
      "allow@dns",
      "allow@host.example.com:tcp:8810",
    ]);
  });

  it("refuses a target it cannot express", () => {
    expect(() => egressRules(spec({ egress: { host: "", port: 8810 } }))).toThrow();
    expect(() => egressRules(spec({ egress: { host: "h", port: 0 } }))).toThrow();
    expect(() => egressRules(spec({ egress: { host: "h", port: 70000 } }))).toThrow();
  });

  it("never allows a private group or a wildcard", () => {
    for (const rule of egressRules(spec())) {
      expect(rule).not.toContain("private");
      expect(rule).not.toContain("*");
    }
  });
});

describe("FakeSandboxProvider", () => {
  it("creates once and adopts on the second ensure", async () => {
    const provider = new FakeSandboxProvider();
    const first = await provider.ensure(spec());
    const second = await provider.ensure(spec());
    expect(first.state).toBe("running");
    expect(second.state).toBe("running");
    expect(provider.names()).toHaveLength(1);
  });

  it("reports the published edge endpoint when it has one", async () => {
    const provider = new FakeSandboxProvider();
    const info = await provider.ensure(spec({ edgePort: 8080 }));
    expect(info.edge).toEqual({ host: "127.0.0.1", port: 8080 });
  });

  it("reports a VM that boots without publishing its port", async () => {
    const provider = new FakeSandboxProvider({ omitEdgePort: true });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(info.edge).toBeNull();
    expect(info.detail).toBe("edge port not published");
  });

  it("carries a create failure into failed, and a later ensure retries", async () => {
    const provider = new FakeSandboxProvider({ failCreate: "image pull failed" });
    const failed = await provider.ensure(spec());
    expect(failed.state).toBe("failed");
    expect(failed.detail).toBe("image pull failed");
    const again = await provider.ensure(spec());
    expect(again.state).toBe("failed");
  });

  it("starts a stopped sandbox instead of creating a second one", async () => {
    const provider = new FakeSandboxProvider();
    await provider.ensure(spec());
    const name = sandboxName("id-alice");
    await provider.stop(name);
    expect((await provider.inspect(name)).state).toBe("stopped");
    const started = await provider.ensure(spec());
    expect(started.state).toBe("running");
    expect(provider.names()).toHaveLength(1);
  });

  it("survives a crash by starting the same sandbox again", async () => {
    const provider = new FakeSandboxProvider();
    await provider.ensure(spec());
    const name = sandboxName("id-alice");
    provider.crash(name);
    expect((await provider.inspect(name)).state).toBe("stopped");
    const recovered = await provider.ensure(spec());
    expect(recovered.state).toBe("running");
    expect(provider.calls.filter((c) => c.op === "ensure")).toHaveLength(2);
  });

  it("reports a failed start without inventing an endpoint", async () => {
    const provider = new FakeSandboxProvider({ failStart: "guest refused to boot" });
    await provider.ensure(spec());
    const name = sandboxName("id-alice");
    await provider.stop(name);
    const info = await provider.ensure(spec());
    expect(info.state).toBe("failed");
    expect(info.edge).toBeNull();
    expect(info.detail).toBe("guest refused to boot");
  });

  it("forgets a removed sandbox and creates a fresh one afterwards", async () => {
    const provider = new FakeSandboxProvider();
    const first = await provider.ensure(spec());
    await provider.remove(first.name);
    expect((await provider.inspect(first.name)).state).toBe("missing");
    expect(provider.names()).toHaveLength(0);
    expect((await provider.ensure(spec())).state).toBe("running");
  });

  it("waits out a slow create when it is told to", async () => {
    const waits: number[] = [];
    const provider = new FakeSandboxProvider({
      createDelayMs: 2_000,
      delay: async (ms) => {
        waits.push(ms);
      },
    });
    const info = await provider.ensure(spec());
    expect(info.state).toBe("running");
    expect(waits).toEqual([2_000]);
  });

  it("exposes only the four state names the controller branches on", async () => {
    const seen = new Set<SandboxState>();
    const provider = new FakeSandboxProvider();
    seen.add((await provider.ensure(spec())).state);
    await provider.stop(sandboxName("id-alice"));
    seen.add((await provider.inspect(sandboxName("id-alice"))).state);
    seen.add((await provider.inspect("omb-gw-never")).state);
    expect([...seen].sort()).toEqual(["missing", "running", "stopped"]);
  });
});
