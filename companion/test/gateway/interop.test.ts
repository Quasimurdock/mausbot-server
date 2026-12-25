// A real WebSocket session, a real close, and a real reconnect: the state machine against the interop fixture.
// No KVM and no microsandbox here; this is the layer above the transport, which is what the sandbox will run.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { credentialHash, fromB64u, keyId, psk } from "../../src/e2e/credentials.ts";
import { TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { dial } from "../../src/e2e/phone.ts";
import { parseConfig, type GatewayConfig } from "../../src/gateway/config.ts";
import { GatewayRuntime, type PhoneSession } from "../../src/gateway/runtime.ts";
import type { GatewayStatus } from "../../src/gateway/status.ts";

const SERVER = fileURLToPath(new URL("../../src/e2e/interop-server.ts", import.meta.url));

interface Ready {
  direct: string;
  k: string;
  deviceToken: string;
}

interface Fixture {
  child: ChildProcess;
  url: string;
  ready: Ready;
}

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
});

/** Starts the fixture and resolves with its ready line; `port` 0 asks the OS for one. */
function fixture(port = "0"): Promise<Fixture> {
  const child = spawn(process.execPath, [SERVER, "--port", port], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  return new Promise<Fixture>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("interop server did not become ready")), 20_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n").find((candidate) => candidate.startsWith("{"));
      if (!line || !out.includes("\n")) return;
      clearTimeout(timer);
      const ready = JSON.parse(line) as Ready;
      resolve({ child, ready, url: ready.direct });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`interop server exited ${String(code)}`));
    });
  });
}

const portOf = (url: string): string => String(new URL(url).port);

function configFor(hostUrl: string, ready: Ready): GatewayConfig {
  const remoteStatic = fromB64u(ready.k);
  expect(remoteStatic).not.toBeNull();
  return parseConfig({
    v: 1,
    identityId: "web-alice",
    deviceId: "dev_web_alice",
    hostUrl,
    remoteStatic: ready.k,
    // The gateway receives the derived psk, never the device token: this is the same derivation the host does.
    psk: psk(credentialHash(ready.deviceToken), keyId(remoteStatic!)).toString("base64url"),
    app: "web-gateway/0.1.0",
    health: { port: 0 },
  });
}

function dialThrough(config: GatewayConfig) {
  return (): Promise<PhoneSession> =>
    dial({
      url: config.hostUrl,
      transportByte: TRANSPORT_DIRECT,
      remoteStatic: config.secrets.remoteStatic,
      psk: config.secrets.psk,
      app: config.app,
      pingIntervalMs: 200,
      pingTimeoutMs: 1_000,
    });
}

const waitFor = async (check: () => boolean, ms = 15_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe("the gateway against the interop host", () => {
  it("opens a real session, survives the host going away, and reconnects to it", async () => {
    const first = await fixture();
    const config = configFor(first.url, first.ready);
    const statuses: GatewayStatus[] = [];
    const runtime = new GatewayRuntime({
      dial: dialThrough(config),
      random: () => 0.5,
      backoff: { baseMs: 200, maxMs: 2_000, stableMs: 10_000 },
      onStatus: (status) => statuses.push(status),
    });

    try {
      runtime.start();
      await waitFor(() => runtime.status().state === "open");
      expect(runtime.status().generation).toBe(1);

      // The host disappears: a plain network close must become a retry, not a removal.
      first.child.kill("SIGTERM");
      await waitFor(() => runtime.status().state === "backoff");
      expect(runtime.status().lastCloseCode).not.toBe(4001);

      // The same port comes back with a fresh host process holding the same key.
      const port = portOf(first.url);
      await waitFor(() => runtime.status().state === "connecting");
      const second = await fixture(port);
      expect(portOf(second.url)).toBe(port);

      await waitFor(() => runtime.status().state === "open");
      expect(runtime.status().reconnects).toBe(1);
      expect(runtime.status().generation).toBeGreaterThan(1);
      expect(statuses.some((status) => status.state === "backoff")).toBe(true);
    } finally {
      runtime.stop();
    }
  }, 60_000);
});
