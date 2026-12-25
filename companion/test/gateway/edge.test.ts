// The browser edge against a real E2E session and the interop fixture host: JWT auth (Bearer and cookie), HTTP
// and static bytes, SSE streaming, WebSocket upgrade, header ownership, reconnect pages and proxy failure pages.
// No KVM and no real data directory: the fixture host is the only origin and every credential is generated here.
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { SignJWT, type JWTPayload } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { b64u, credentialHash, fromB64u, keyId, psk } from "../../src/e2e/credentials.ts";
import { TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { dial } from "../../src/e2e/phone.ts";
import type { E2ESession } from "../../src/e2e/session.ts";
import { LoopbackOriginBridge, type BridgeEndpoint, type BridgeSession } from "../../src/gateway/bridge.ts";
import { parseConfig, type GatewayConfig } from "../../src/gateway/config.ts";
import { listenEdge, type ListeningEdgeServer } from "../../src/gateway/edge.ts";
import { RECONNECT_TEXT, RETRY_TEXT } from "../../src/gateway/edge-page.ts";
import { startGateway } from "../../src/gateway/main.ts";
import { initialStatus, type GatewayStatus } from "../../src/gateway/status.ts";

const SERVER = fileURLToPath(new URL("../../src/e2e/interop-server.ts", import.meta.url));
const ISSUER = "https://control-plane.example.test";
const IDENTITY = "web-alice";
const TENANT = "tenant-a";
const COOKIE_NAME = "omb_gw";

const signing = generateKeyPairSync("ed25519");
const publicPem = signing.publicKey.export({ type: "spki", format: "pem" }).toString();

interface Ready {
  direct: string;
  k: string;
  deviceToken: string;
}

interface Fixture {
  child: ChildProcess;
  ready: Ready;
  url: string;
}

const children: ChildProcess[] = [];
let sharedChild: ChildProcess | null = null;
let shared: Fixture;

function launchFixture(port = "0", track = true): Promise<Fixture> {
  const child = spawn(process.execPath, [SERVER, "--port", port], { stdio: ["pipe", "pipe", "ignore"] });
  if (track) children.push(child);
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

beforeAll(async () => {
  shared = await launchFixture("0", false);
  sharedChild = shared.child;
});

afterAll(() => {
  sharedChild?.kill("SIGTERM");
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await delay(20);
  }
}

function configFor(ready: Ready, options: { auth?: boolean; overrides?: Record<string, unknown> } = {}): GatewayConfig {
  const remoteStatic = fromB64u(ready.k);
  if (!remoteStatic) throw new Error("fixture key is not base64url");
  const raw: Record<string, unknown> = {
    v: 1,
    identityId: IDENTITY,
    deviceId: "dev_web_alice",
    hostUrl: ready.direct,
    remoteStatic: ready.k,
    psk: psk(credentialHash(ready.deviceToken), keyId(remoteStatic)).toString("base64url"),
    app: "web-gateway/0.1.0",
    edge: { host: "127.0.0.1", port: 0 },
    health: { host: "127.0.0.1", port: 0 },
  };
  if (options.auth !== false) {
    raw.auth = { issuer: ISSUER, publicKey: publicPem, tenant: TENANT, cookieName: COOKIE_NAME };
  }
  return parseConfig({ ...raw, ...options.overrides });
}

async function signToken(over: Record<string, unknown> = {}, key: KeyObject = signing.privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: IDENTITY,
    sub: "user-alice",
    tid: TENANT,
    iat: now,
    exp: now + 300,
    jti: randomBytes(12).toString("hex"),
    ...over,
  } as JWTPayload)
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
    .sign(key);
}

function dialTo(ready: Ready): Promise<E2ESession<never>> {
  const remoteStatic = fromB64u(ready.k);
  if (!remoteStatic) throw new Error("fixture key is not base64url");
  return dial({
    url: ready.direct,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic,
    psk: psk(credentialHash(ready.deviceToken), keyId(remoteStatic)),
    app: "web-gateway/test",
    pingIntervalMs: 200,
    pingTimeoutMs: 1_000,
  });
}

const openStatus = (): GatewayStatus => ({ ...initialStatus(0), state: "open" });

interface RealEdge {
  session: E2ESession<never>;
  bridge: LoopbackOriginBridge;
  edge: ListeningEdgeServer;
  port: number;
  endpoint: BridgeEndpoint;
  close(): Promise<void>;
}

async function realEdge(ready: Ready = shared.ready): Promise<RealEdge> {
  const session = await dialTo(ready);
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 150 });
  const endpoint = await bridge.start(session as unknown as BridgeSession);
  const edge = await listenEdge({
    config: configFor(ready),
    status: openStatus,
    endpoint: () => bridge.endpoint,
  });
  return {
    session,
    bridge,
    edge,
    port: edge.port,
    endpoint,
    close: async () => {
      await edge.close();
      await bridge.close();
      session.shutdown();
    },
  };
}

interface HttpReply {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

function edgeRequest(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  options: { method?: string; body?: Buffer } = {},
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const allHeaders: Record<string, string> = { host: "edge.test", ...headers };
    if (options.body) allHeaders["content-length"] = String(options.body.length);
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: allHeaders, agent: false, setHost: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

interface Chunk {
  at: number;
  data: Buffer;
}

function rawRoundTrip(port: number, request: string, ms = 10_000): Promise<{ data: Buffer; chunks: Chunk[] }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Chunk[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw request timed out"));
    }, ms);
    socket.on("error", reject);
    socket.once("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push({ at: Date.now(), data: chunk }));
    socket.once("end", () => {
      clearTimeout(timer);
      resolve({ data: Buffer.concat(chunks.map((chunk) => chunk.data)), chunks });
    });
  });
}

function connectLocal(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const onError = (error: Error) => reject(error);
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      socket.on("error", () => {});
      resolve(socket);
    });
  });
}

function expectClosed(port: number, send: (socket: Socket) => void, ms = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("local connection stayed open"));
    }, ms);
    socket.on("error", () => {});
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect", () => send(socket));
  });
}

function firstChunk(socket: Socket, ms = 10_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no data arrived")), ms);
    socket.once("error", reject);
    socket.once("data", (chunk: Buffer) => {
      clearTimeout(timer);
      resolve(chunk);
    });
  });
}

async function waitForHttp(
  port: number,
  path: string,
  headers: Record<string, string>,
  status: number,
  ms = 25_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const reply = await edgeRequest(port, path, headers);
      if (reply.status === status) return;
    } catch {
      // The listener or the bridge may still be settling.
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for HTTP ${status} on ${path}`);
    await delay(50);
  }
}

interface OriginRecord {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

interface RecordingOrigin {
  port: number;
  requests: OriginRecord[];
  close(): Promise<void>;
}

async function recordingOrigin(): Promise<RecordingOrigin> {
  const requests: OriginRecord[] = [];
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

interface RecorderEdge {
  bridge: LoopbackOriginBridge;
  edge: ListeningEdgeServer;
  endpoint: BridgeEndpoint;
  close(): Promise<void>;
}

async function edgeOntoOrigin(config: GatewayConfig, originPort: number): Promise<RecorderEdge> {
  const session: BridgeSession = {
    closed: new Promise<number>(() => {}),
    openStream: () => connect({ host: "127.0.0.1", port: originPort }),
  };
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 200 });
  const endpoint = await bridge.start(session);
  const edge = await listenEdge({ config, status: openStatus, endpoint: () => bridge.endpoint });
  return {
    bridge,
    edge,
    endpoint,
    close: async () => {
      await edge.close();
      await bridge.close();
    },
  };
}

async function reserveClosedPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface Trap {
  port: number;
  hits: () => number;
  close(): Promise<void>;
}

function listeningTrap(): Promise<Trap> {
  let hits = 0;
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    hits += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        hits: () => hits,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("web gateway edge (GW-204)", () => {
  it("proxies a valid Bearer request and a fixture asset, and accepts the configured cookie for HTTP", async () => {
    const harness = await realEdge();
    try {
      const token = await signToken();
      const page = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${token}` });
      expect(page.status).toBe(200);
      expect(page.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(page.body.toString())).toEqual({ ok: true });

      // The fixture has no `/` page or static file; `/bytes` is its binary asset route (Content-Length and Range).
      const asset = await edgeRequest(harness.port, "/bytes?n=256", { authorization: `Bearer ${token}` });
      expect(asset.status).toBe(200);
      expect(asset.headers["content-type"]).toBe("application/octet-stream");
      expect(asset.body).toHaveLength(256);
      expect([0, 1, 250, 251, 255].every((index) => asset.body[index] === index % 251)).toBe(true);

      const ranged = await edgeRequest(harness.port, "/bytes?n=64", {
        authorization: `Bearer ${token}`,
        range: "bytes=10-19",
      });
      expect(ranged.status).toBe(206);
      expect(ranged.headers["content-range"]).toBe("bytes 10-19/64");
      expect(ranged.body).toHaveLength(10);
      expect(ranged.body[0]).toBe(10 % 251);

      const cookie = await edgeRequest(harness.port, "/api/health", { cookie: `${COOKIE_NAME}=${token}` });
      expect(cookie.status).toBe(200);
      await waitFor(() => harness.session.activeStreams === 0);
    } finally {
      await harness.close();
    }
  });

  it("streams an SSE response chunk by chunk through the edge", async () => {
    const harness = await realEdge();
    try {
      const token = await signToken();
      const request =
        "GET /sse?events=3&size=6&gapMs=70 HTTP/1.1\r\nHost: origin\r\n" +
        `Authorization: Bearer ${token}\r\nConnection: close\r\n\r\n`;
      const { data, chunks } = await rawRoundTrip(harness.port, request);
      const text = data.toString("latin1");
      const body = text.slice(text.indexOf("\r\n\r\n") + 4);
      expect(body).toContain("data: aaaaaa");
      expect(body).toContain("event: end\ndata: {}\n\n");
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks[0].data.toString("latin1")).not.toContain("event: end");
      expect(chunks[chunks.length - 1].at - chunks[0].at).toBeGreaterThanOrEqual(80);
    } finally {
      await harness.close();
    }
  });

  it("carries a WebSocket upgrade authenticated by the configured cookie and echoes frames unchanged", async () => {
    const harness = await realEdge();
    try {
      const token = await signToken();
      const socket = await connectLocal(harness.port);
      const received: Buffer[] = [];
      const upgraded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("upgrade timed out")), 10_000);
        socket.on("data", (chunk: Buffer) => {
          received.push(chunk);
          if (Buffer.concat(received).toString("latin1").includes("\r\n\r\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        socket.once("error", reject);
      });
      const key = randomBytes(16).toString("base64");
      socket.write(
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nCookie: ${COOKIE_NAME}=${token}\r\n` +
          "X-OMB-Loopback: forged\r\n\r\n",
      );
      await upgraded;
      expect(Buffer.concat(received).toString("latin1")).toContain("101 Switching Protocols");

      const mask = randomBytes(4);
      const text = Buffer.from("hello edge");
      const masked = Buffer.from(text.map((byte, index) => byte ^ mask[index % 4]));
      socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | text.length]), mask, masked]));

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("echo timed out")), 10_000);
        const check = () => {
          if (Buffer.concat(received).toString("latin1").includes("hello edge")) {
            clearTimeout(timer);
            resolve();
          }
        };
        socket.on("data", check);
        check();
      });

      socket.resetAndDestroy();
      await waitFor(() => harness.session.activeStreams === 0);
    } finally {
      await harness.close();
    }
  });

  it("refuses missing, expired, other-identity and wrong-tenant credentials without touching the origin", async () => {
    const harness = await realEdge();
    try {
      const now = Math.floor(Date.now() / 1000);
      const cases: Array<{ token?: string; headers?: Record<string, string>; status: number }> = [
        { status: 401 },
        {
          headers: { "x-forwarded-user": "user-alice", "x-user": "user-alice", "x-auth-request-user": "user-alice" },
          status: 401,
        },
        { token: await signToken({ exp: now - 60 }), status: 401 },
        { token: await signToken({ aud: "web-bob" }), status: 401 },
        { token: await signToken({ iss: "https://other-issuer.example.test" }), status: 401 },
        { token: await signToken({ tid: "tenant-b" }), status: 403 },
      ];
      for (const entry of cases) {
        const headers: Record<string, string> = { ...entry.headers };
        if (entry.token !== undefined) headers.authorization = `Bearer ${entry.token}`;
        const reply = await edgeRequest(harness.port, "/api/health", headers);
        expect(reply.status).toBe(entry.status);
        expect(reply.body.toString()).toBe('{"error":"unauthorized"}');
      }

      const key = randomBytes(16).toString("base64");
      const upgrade = await rawRoundTrip(
        harness.port,
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nX-Forwarded-User: user-alice\r\n\r\n`,
      );
      expect(upgrade.data.toString("latin1").startsWith("HTTP/1.1 401")).toBe(true);
      expect(upgrade.data.toString("latin1")).toContain('{"error":"unauthorized"}');

      await delay(50);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.bridge.connections).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it("strips client loopback headers and injects its own secret, Host and forwarding metadata", async () => {
    const harness = await realEdge();
    const origin = await recordingOrigin();
    const recorder = await edgeOntoOrigin(configFor(shared.ready), origin.port);
    try {
      const token = await signToken();

      const spoofedLoopback =
        `GET /api/health HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\n` +
        "X-OMB-Loopback: forged\r\nx-omb-loopback: also-forged\r\nConnection: close\r\n\r\n";
      const throughEdge = await rawRoundTrip(harness.port, spoofedLoopback);
      expect(throughEdge.data.toString("latin1")).toContain('{"ok":true}');

      await expectClosed(harness.endpoint.port, (socket) =>
        socket.write("GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: forged\r\nConnection: close\r\n\r\n"),
      );
      await delay(50);
      expect(harness.session.activeStreams).toBe(0);

      const reply = await edgeRequest(recorder.edge.port, "/echo?a=1&b=2", {
        host: "origin.example:8443",
        authorization: `Bearer ${token}`,
        cookie: `${COOKIE_NAME}=${token}; app=keep`,
        "x-omb-loopback": "forged",
        "x-forwarded-user": "admin",
        "x-user": "admin",
        "x-auth-request-user": "admin",
        "x-forwarded-for": "203.0.113.9",
        "x-forwarded-host": "spoofed.example",
        "x-forwarded-proto": "https",
      });
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body.toString())).toEqual({ ok: true });

      const get = origin.requests[0];
      expect(get).toBeDefined();
      expect(get.method).toBe("GET");
      expect(get.url).toBe("/echo?a=1&b=2");
      expect(get.headers.host).toBe("origin.example:8443");
      expect(get.headers["x-omb-loopback"]).toBe(recorder.endpoint.secret);
      expect(get.headers["x-omb-loopback"]).not.toBe("forged");
      expect(get.headers["x-forwarded-for"]).toBe("127.0.0.1");
      expect(get.headers["x-forwarded-host"]).toBe("origin.example:8443");
      expect(get.headers["x-forwarded-proto"]).toBe("http");
      expect(get.headers["x-forwarded-user"]).toBeUndefined();
      expect(get.headers["x-user"]).toBeUndefined();
      expect(get.headers["x-auth-request-user"]).toBeUndefined();
      expect(get.headers.authorization).toBeUndefined();
      expect(get.headers.cookie).toBe("app=keep");

      const echo = await edgeRequest(
        recorder.edge.port,
        "/echo?x=1",
        { authorization: `Bearer ${token}` },
        { method: "POST", body: Buffer.from("hello edge") },
      );
      expect(echo.status).toBe(200);
      const post = origin.requests[1];
      expect(post.method).toBe("POST");
      expect(post.url).toBe("/echo?x=1");
      expect(post.body).toBe("hello edge");
      expect(post.headers["x-omb-loopback"]).toBe(recorder.endpoint.secret);
    } finally {
      await recorder.close();
      await origin.close();
      await harness.close();
    }
  });

  it("refuses every request and upgrade when auth is not configured, without touching the bridge", async () => {
    const trap = await listeningTrap();
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const secret = "s".repeat(43);
    const edge = await listenEdge({
      config: configFor(shared.ready, { auth: false }),
      status: openStatus,
      endpoint: () => ({ port: trap.port, secret }),
      log: (event, fields) => events.push({ event, fields }),
    });
    try {
      const reply = await edgeRequest(edge.port, "/api/health", {
        authorization: "Bearer not.a.jwt",
        "x-forwarded-user": "user-alice",
      });
      expect(reply.status).toBe(503);
      expect(reply.body.toString()).not.toContain('{"ok":true}');

      const key = randomBytes(16).toString("base64");
      const upgrade = await rawRoundTrip(
        edge.port,
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      expect(upgrade.data.toString("latin1").startsWith("HTTP/1.1 503")).toBe(true);

      await delay(50);
      expect(trap.hits()).toBe(0);
      expect(events.some((entry) => entry.event === "edge_auth_not_configured")).toBe(true);
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(JSON.stringify(events)).not.toContain("not.a.jwt");
    } finally {
      await edge.close();
      await trap.close();
    }
  });

  it("shows the reconnect page for every non-open state without leaking internal detail", async () => {
    let state: GatewayStatus = initialStatus(0);
    const edge = await listenEdge({ config: configFor(shared.ready), status: () => state, endpoint: () => null });
    try {
      const token = await signToken();
      const states: GatewayStatus[] = [
        { ...initialStatus(0), state: "idle" },
        { ...initialStatus(0), state: "connecting" },
        { ...initialStatus(0), state: "backoff", attempt: 3, lastCloseCode: 1006, lastFailure: "SessionClosed" },
        { ...initialStatus(0), state: "stopped", lastCloseCode: 4001, lastFailure: "DeviceRemoved" },
      ];
      for (const next of states) {
        state = next;
        const reply = await edgeRequest(edge.port, "/api/health", { authorization: `Bearer ${token}` });
        expect(reply.status).toBe(503);
        expect(reply.headers["content-type"]).toContain("text/html");
        expect(reply.headers["retry-after"]).toBe("2");
        const body = reply.body.toString("utf8");
        expect(body).toContain(RECONNECT_TEXT);
        expect(body).toContain("<button");
        expect(body).toContain(RETRY_TEXT);
        expect(body).toContain("location.reload()");
        for (const leak of [token, "1006", "4001", "SessionClosed", "DeviceRemoved", "backoff", "stopped", "ECONN", "Error"]) {
          expect(body).not.toContain(leak);
        }
      }

      const key = randomBytes(16).toString("base64");
      const upgrade = await rawRoundTrip(
        edge.port,
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nCookie: ${COOKIE_NAME}=${token}\r\n\r\n`,
      );
      const raw = upgrade.data.toString("utf8");
      expect(raw.startsWith("HTTP/1.1 503")).toBe(true);
      expect(raw).toContain(RECONNECT_TEXT);
      expect(raw).toContain(RETRY_TEXT);
    } finally {
      await edge.close();
    }
  });

  it("returns clear 502 and 504 pages when the bridge cannot be reached or does not answer", async () => {
    const token = await signToken();
    const secret = "q".repeat(43);
    const closedPort = await reserveClosedPort();
    const refusing = await listenEdge({
      config: configFor(shared.ready),
      status: openStatus,
      endpoint: () => ({ port: closedPort, secret }),
    });
    const trap = await listeningTrap();
    const silent = await listenEdge({
      config: configFor(shared.ready),
      status: openStatus,
      endpoint: () => ({ port: trap.port, secret }),
      upstreamTimeoutMs: 150,
    });
    try {
      const refused = await edgeRequest(refusing.port, "/api/health", { authorization: `Bearer ${token}` });
      expect(refused.status).toBe(502);
      const refusedBody = refused.body.toString("utf8");
      expect(refusedBody).toContain("无法连接到你的电脑");
      expect(refusedBody).toContain(RETRY_TEXT);
      for (const leak of [secret, "ECONNREFUSED", "127.0.0.1", String(closedPort), "Error"]) {
        expect(refusedBody).not.toContain(leak);
      }

      const timedOut = await edgeRequest(silent.port, "/api/health", { authorization: `Bearer ${token}` });
      expect(timedOut.status).toBe(504);
      const timeoutBody = timedOut.body.toString("utf8");
      expect(timeoutBody).toContain("连接超时");
      expect(timeoutBody).toContain(RETRY_TEXT);
      for (const leak of [secret, "127.0.0.1", String(trap.port), "ECONN", "Error"]) {
        expect(timeoutBody).not.toContain(leak);
      }
    } finally {
      await refusing.close();
      await silent.close();
      await trap.close();
    }
  });
});

describe("web gateway reconnect page (GW-205)", () => {
  it("shows the reconnect page and closes in-flight proxies when the real host goes away, then resumes", async () => {
    const first = await launchFixture();
    const config = configFor(first.ready);
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const running = await startGateway(config, (event, fields) => events.push({ event, fields }));
    const port = running.edge.port;
    try {
      const token = await signToken();
      const authorization = { authorization: `Bearer ${token}` };
      await waitForHttp(port, "/api/health", authorization, 200, 30_000);

      const hanging = await connectLocal(port);
      const closed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 10_000);
        hanging.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        hanging.on("error", () => {});
      });
      hanging.write(`GET /hang HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
      const start = await firstChunk(hanging);
      expect(start.toString("latin1")).toContain("data: start");

      first.child.kill("SIGTERM");
      expect(await closed).toBe(true);
      await waitFor(() => running.runtime.status().state !== "open", 15_000);

      const unauthenticated = await edgeRequest(port, "/api/health", {});
      expect(unauthenticated.status).toBe(401);

      const offline = await edgeRequest(port, "/api/health", authorization);
      expect(offline.status).toBe(503);
      const offlineBody = offline.body.toString("utf8");
      expect(offlineBody).toContain(RECONNECT_TEXT);
      expect(offlineBody).toContain(RETRY_TEXT);
      for (const leak of [token, b64u(config.secrets.psk), first.url, "1006", "ECONNREFUSED", "SessionClosed"]) {
        expect(offlineBody).not.toContain(leak);
      }

      await launchFixture(new URL(first.url).port);
      await waitForHttp(port, "/api/health", authorization, 200, 30_000);
      const resumed = await edgeRequest(port, "/api/health", authorization);
      expect(resumed.status).toBe(200);
      expect(JSON.parse(resumed.body.toString())).toEqual({ ok: true });
      expect(running.runtime.status().reconnects).toBeGreaterThanOrEqual(1);

      expect(JSON.stringify(events)).not.toContain(token);
      expect(JSON.stringify(events)).not.toContain(b64u(config.secrets.psk));
    } finally {
      await running.stop();
    }
  }, 60_000);
});
