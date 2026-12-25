import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { b64u } from "../../src/e2e/credentials.ts";
import { parseConfig } from "../../src/gateway/config.ts";
import { listenHealth, type ListeningHealthServer } from "../../src/gateway/health.ts";
import { initialStatus, type GatewayStatus } from "../../src/gateway/status.ts";

function config(port = 0) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return parseConfig({
    v: 1,
    identityId: "gateway-under-test",
    deviceId: "dev_health",
    hostUrl: "ws://127.0.0.1:8810/v1/e2e",
    remoteStatic: b64u(new Uint8Array(spki.subarray(spki.length - 65))),
    psk: b64u(randomBytes(32)),
    health: { host: "127.0.0.1", port },
  });
}

let running: ListeningHealthServer | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
});

async function serve(status: () => GatewayStatus): Promise<string> {
  const cfg = config(0);
  running = await listenHealth({ config: cfg, status, now: () => 1_000, restarts: () => 3 });
  return `http://127.0.0.1:${running.port}`;
}

describe("gateway health surface", () => {
  it("answers /healthz while the process is alive, whatever the session is doing", async () => {
    const base = await serve(() => initialStatus(0));
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok\n");
  });

  it("answers 503 with the state until the session is open", async () => {
    const base = await serve(() => ({ ...initialStatus(0), state: "backoff", attempt: 3 }));
    const response = await fetch(`${base}/readyz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "backoff", carrier: "ws", attempt: 3, retryable: true });
  });

  it("says a stopped gateway will not retry", async () => {
    const base = await serve(() => ({ ...initialStatus(0), state: "stopped" }));
    const response = await fetch(`${base}/readyz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ state: "stopped", retryable: false });
  });

  it("answers 200 once the session is open, and serves metrics to loopback", async () => {
    const status: GatewayStatus = { ...initialStatus(0), state: "open", openedAt: 500, generation: 1 };
    const base = await serve(() => status);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);

    const metrics = await fetch(`${base}/metrics`);
    expect(metrics.status).toBe(200);
    const text = await metrics.text();
    expect(text).toContain("omb_gateway_session_up");
    expect(text).toContain("omb_gateway_restarts_total");
    expect(text).toContain("} 3");
    // 500 ms of session age at now() = 1000.
    expect(text).toContain("0.500");
  });

  it("refuses anything but GET and HEAD, and unknown paths", async () => {
    const base = await serve(() => initialStatus(0));
    expect((await fetch(`${base}/healthz`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
