// GW-206 browser channel suite: authentication, cross-tenant refusal, header ownership, HTTP/1.1 keep-alive,
// chunked upload and download, Range, SSE, WebSocket upgrade and disconnect cleanup. Every case runs a real
// E2ESession to a host process, the loopback origin bridge and the authenticated edge listening in-process.
// No KVM and no real data directory: fixture keys and JWTs are generated per run.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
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
const HEAD_END = Buffer.from("\r\n\r\n");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const signing = generateKeyPairSync("ed25519");
const publicPem = signing.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherSigning = generateKeyPairSync("ed25519");

const moduleUrl = (relative: string): string => pathToFileURL(fileURLToPath(new URL(relative, import.meta.url))).href;

// A host process that serves the same E2E computer side as the interop fixture, but whose origin reflects the
// request headers it received. The fixture origin has no route for that, and the origin has to live in the host
// process because that is where the E2E streams end.
const ECHO_HOST_SCRIPT = `
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { b64u, credentialHash, keyId, psk } from ${JSON.stringify(moduleUrl("../../src/e2e/credentials.ts"))};
import { generateKeyPair, MAX_RECORD_BYTES, TRANSPORT_DIRECT } from ${JSON.stringify(moduleUrl("../../src/e2e/noise.ts"))};
import { E2ESession } from ${JSON.stringify(moduleUrl("../../src/e2e/session.ts"))};
import { acceptWebSocket } from ${JSON.stringify(moduleUrl("../../src/e2e/ws-server.ts"))};

const T = generateKeyPair();
const deviceToken = "omb_" + randomBytes(24).toString("base64url");
const candidates = [{ id: "device", psk: psk(credentialHash(deviceToken), keyId(T.publicKey)) }];

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

const origin = createServer((req, res) => {
  readBody(req).then((body) => {
    const payload = JSON.stringify({
      method: req.method,
      url: req.url,
      rawHeaders: req.rawHeaders,
      transferEncoding: req.headers["transfer-encoding"] ?? null,
      contentLength: req.headers["content-length"] ?? null,
      bytes: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
      body: body.length <= 1024 ? body.toString("utf8") : null,
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
});

const server = createServer((_req, res) => res.writeHead(404).end());
server.on("upgrade", (req, socket, head) => {
  let session = null;
  acceptWebSocket(req, socket, head, { protocol: "omb-e2e.v1", maxPayload: MAX_RECORD_BYTES }, (connection) => {
    session = E2ESession.computer({
      transport: connection,
      transportByte: TRANSPORT_DIRECT,
      staticKey: T,
      candidates: () => candidates,
      connectOrigin: () =>
        new Promise((resolve, reject) => {
          const upstream = connect({ host: "127.0.0.1", port: origin.address().port, allowHalfOpen: true }, () => resolve(upstream));
          upstream.once("error", reject);
        }),
    });
    return {
      message: (data, binary) => { if (session) session.receive(data, binary); },
      close: (code) => { if (session) session.transportClosed(code, connection); },
    };
  });
});

await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
console.log(JSON.stringify({
  ready: true,
  direct: "ws://127.0.0.1:" + server.address().port + "/v1/e2e",
  k: b64u(T.publicKey),
  deviceToken,
}));
const stop = () => {
  server.closeAllConnections();
  origin.closeAllConnections();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
`;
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

function launchServer(args: readonly string[], label: string, track = true): Promise<Fixture> {
  const child = spawn(process.execPath, [...args], { stdio: ["pipe", "pipe", "ignore"] });
  if (track) children.push(child);
  return new Promise<Fixture>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`${label} did not become ready`)), 20_000);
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
      reject(new Error(`${label} exited ${String(code)}`));
    });
  });
}

function launchFixture(port = "0", track = true): Promise<Fixture> {
  return launchServer([SERVER, "--port", port], "interop server", track);
}

function launchEchoHost(track = true): Promise<Fixture> {
  return launchServer(["--input-type=module", "-e", ECHO_HOST_SCRIPT], "echo host", track);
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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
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
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 300 });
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
interface HeadInfo {
  status: number;
  statusLine: string;
  headers: Record<string, string>;
}

function parseHead(text: string): HeadInfo {
  const lines = text.split("\r\n");
  const statusLine = lines[0] ?? "";
  const match = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
  if (!match) throw new Error(`unexpected status line: ${statusLine.slice(0, 40)}`);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    if (line.length === 0) break;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = headers[name];
    headers[name] = existing === undefined ? value : `${existing}, ${value}`;
  }
  return { status: Number(match[1]), statusLine, headers };
}

function decodeChunked(buffer: Buffer, start: number): { body: Buffer; end: number } | null {
  const parts: Buffer[] = [];
  let offset = start;
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n", offset);
    if (lineEnd === -1) return null;
    const sizeText = (buffer.subarray(offset, lineEnd).toString("latin1").split(";")[0] ?? "").trim();
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size < 0) throw new Error("bad chunk size");
    offset = lineEnd + 2;
    if (size === 0) {
      if (buffer.length < offset + 2) return null;
      if (buffer[offset] !== 0x0d || buffer[offset + 1] !== 0x0a) throw new Error("chunked response is malformed");
      return { body: Buffer.concat(parts), end: offset + 2 };
    }
    if (buffer.length < offset + size + 2) return null;
    parts.push(buffer.subarray(offset, offset + size));
    offset += size + 2;
  }
}

function parseServerFrame(buffer: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | null {
  if (buffer.length < 2) return null;
  const first = buffer[0] ?? 0;
  const second = buffer[1] ?? 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  let mask: Buffer | null = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask) {
    for (let index = 0; index < payload.length; index += 1) payload[index] = (payload[index] ?? 0) ^ (mask[index & 3] ?? 0);
  }
  return { opcode, payload, rest: buffer.subarray(offset + length) };
}

function clientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) masked[index] = (masked[index] ?? 0) ^ (mask[index & 3] ?? 0);
  let head: Buffer;
  if (payload.length < 126) {
    head = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65_536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, mask, masked]);
}

function chunkedPart(data: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`, "latin1"), data, Buffer.from("\r\n")]);
}

function headerMap(rawHeaders: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    const value = rawHeaders[index + 1] ?? "";
    const existing = map.get(name);
    if (existing) existing.push(value);
    else map.set(name, [value]);
  }
  return map;
}

interface RawResponse extends HeadInfo {
  body: Buffer;
}

class RawClient {
  readonly socket: Socket;
  readonly closed: Promise<void>;
  #buffer: Buffer = Buffer.alloc(0);
  #chunks: Array<{ at: number; data: Buffer }> = [];
  #closedFlag = false;
  #waiters = new Set<() => void>();
  #resolveClosed!: () => void;

  constructor(socket: Socket) {
    this.socket = socket;
    this.closed = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
    socket.on("data", (chunk: Buffer) => {
      this.#chunks.push({ at: Date.now(), data: chunk });
      this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
      this.#notify();
    });
    socket.on("error", () => {});
    socket.once("close", () => {
      this.#closedFlag = true;
      this.#resolveClosed();
      this.#notify();
    });
  }

  static open(port: number): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.removeListener("error", reject);
        resolve(new RawClient(socket));
      });
    });
  }

  get chunks(): ReadonlyArray<{ at: number; data: Buffer }> {
    return this.#chunks;
  }

  get buffer(): Buffer {
    return this.#buffer;
  }

  get closedNow(): boolean {
    return this.#closedFlag;
  }

  write(data: string | Buffer): void {
    this.socket.write(data);
  }

  close(): Promise<void> {
    if (!this.socket.destroyed) this.socket.destroy();
    return this.closed;
  }

  #notify(): void {
    for (const waiter of Array.from(this.#waiters)) waiter();
  }

  waitFor<T>(probe: () => T | null, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) clearTimeout(timer);
        this.#waiters.delete(check);
      };
      const check = (): void => {
        let value: T | null;
        try {
          value = probe();
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (value !== null) {
          cleanup();
          resolve(value);
          return;
        }
        if (this.#closedFlag) {
          cleanup();
          reject(new Error(`connection closed while waiting for ${label}`));
        }
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${label}`));
      }, ms);
      this.#waiters.add(check);
      check();
    });
  }

  peekHead(): HeadInfo | null {
    const index = this.#buffer.indexOf(HEAD_END);
    if (index === -1) return null;
    return parseHead(this.#buffer.subarray(0, index + 4).toString("latin1"));
  }

  async readHead(ms = 10_000, label = "response head"): Promise<HeadInfo> {
    const end = await this.waitFor(
      () => {
        const index = this.#buffer.indexOf(HEAD_END);
        return index === -1 ? null : index + 4;
      },
      ms,
      label,
    );
    const info = parseHead(this.#buffer.subarray(0, end).toString("latin1"));
    this.#buffer = this.#buffer.subarray(end);
    return info;
  }

  async readResponse(ms = 10_000, label = "response"): Promise<RawResponse> {
    const complete = await this.waitFor(
      () => {
        const headEnd = this.#buffer.indexOf(HEAD_END);
        if (headEnd === -1) return null;
        const info = parseHead(this.#buffer.subarray(0, headEnd + 4).toString("latin1"));
        const bodyStart = headEnd + 4;
        const transferEncoding = (info.headers["transfer-encoding"] ?? "").toLowerCase();
        if (transferEncoding.includes("chunked")) {
          const decoded = decodeChunked(this.#buffer, bodyStart);
          if (!decoded) return null;
          return { info, body: decoded.body, end: decoded.end };
        }
        const lengthHeader = info.headers["content-length"];
        if (lengthHeader !== undefined) {
          const length = Number(lengthHeader);
          if (!Number.isFinite(length) || length < 0) throw new Error("bad content-length");
          if (this.#buffer.length < bodyStart + length) return null;
          return { info, body: Buffer.from(this.#buffer.subarray(bodyStart, bodyStart + length)), end: bodyStart + length };
        }
        if (!this.#closedFlag) return null;
        return { info, body: Buffer.from(this.#buffer.subarray(bodyStart)), end: this.#buffer.length };
      },
      ms,
      label,
    );
    this.#buffer = this.#buffer.subarray(complete.end);
    return { ...complete.info, body: complete.body };
  }

  async readFrame(ms = 10_000, label = "websocket frame"): Promise<{ opcode: number; payload: Buffer }> {
    const frame = await this.waitFor(() => parseServerFrame(this.#buffer), ms, label);
    this.#buffer = frame.rest;
    return { opcode: frame.opcode, payload: frame.payload };
  }
}
describe("GW-206 browser channel: authentication", () => {
  it("rejects missing, expired, malformed, wrong-signature and identity-header-only credentials with one 401 body, opening no stream", async () => {
    const harness = await realEdge();
    try {
      const now = Math.floor(Date.now() / 1000);
      const token = await signToken();
      const wrongKeyToken = await signToken({}, otherSigning.privateKey);
      const cases: Array<{ name: string; headers: Record<string, string> }> = [
        { name: "no credential", headers: {} },
        {
          name: "forged identity headers",
          headers: { "x-forwarded-user": "user-alice", "x-user": "user-alice", "x-auth-request-user": "user-alice" },
        },
        { name: "expired", headers: { authorization: `Bearer ${await signToken({ exp: now - 60, iat: now - 3600 })}` } },
        { name: "not a jwt", headers: { authorization: "Bearer not-a-jwt" } },
        { name: "garbage segments", headers: { authorization: "Bearer aaa.bbb.ccc" } },
        { name: "wrong signature", headers: { authorization: `Bearer ${wrongKeyToken}` } },
      ];
      for (const entry of cases) {
        const reply = await edgeRequest(harness.port, "/api/health", entry.headers);
        expect(reply.status, entry.name).toBe(401);
        expect(reply.body.toString(), entry.name).toBe('{"error":"unauthorized"}');
        expect(reply.headers["content-type"], entry.name).toContain("application/json");
        expect(reply.headers["www-authenticate"], entry.name).toContain("Bearer");
        for (const leak of [token, "expired", "signature", "missing_token", "malformed", "tenant"]) {
          expect(reply.body.toString(), entry.name).not.toContain(leak);
        }
      }
      await delay(50);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.bridge.connections).toBe(0);

      const bearer = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${token}` });
      expect(bearer.status).toBe(200);
      expect(JSON.parse(bearer.body.toString())).toEqual({ ok: true });

      const cookie = await edgeRequest(harness.port, "/api/health", { cookie: `${COOKIE_NAME}=${token}` });
      expect(cookie.status).toBe(200);
      expect(JSON.parse(cookie.body.toString())).toEqual({ ok: true });
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0, 10_000);
    } finally {
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: cross-tenant isolation", () => {
  it("rejects another identity's valid token (wrong aud or tid) with 401/403 without reaching the origin, then accepts this gateway's own token", async () => {
    const harness = await realEdge();
    try {
      const ordinary = await edgeRequest(harness.port, "/api/health", { authorization: "Bearer not-a-jwt" });
      expect(ordinary.status).toBe(401);

      const cases: Array<{ name: string; token: string; status: number }> = [
        {
          name: "other identity and other tenant",
          token: await signToken({ sub: "user-bob", aud: "web-bob", tid: "tenant-b" }),
          status: 403,
        },
        { name: "other tenant, same identity", token: await signToken({ tid: "tenant-b" }), status: 403 },
        { name: "other identity, same tenant", token: await signToken({ aud: "web-bob" }), status: 401 },
      ];
      for (const entry of cases) {
        const reply = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${entry.token}` });
        expect(reply.status, entry.name).toBe(entry.status);
        expect(reply.body.toString(), entry.name).toBe(ordinary.body.toString());
        expect(reply.body.toString(), entry.name).toBe('{"error":"unauthorized"}');
        expect(reply.headers["content-type"], entry.name).toBe(ordinary.headers["content-type"]);
      }
      await delay(50);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.bridge.connections).toBe(0);

      const own = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${await signToken()}` });
      expect(own.status).toBe(200);
      expect(JSON.parse(own.body.toString())).toEqual({ ok: true });
    } finally {
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: header injection", () => {
  it("strips client loopback and identity headers, overwrites forwarding metadata, drops credentials and keeps Host at the origin", async () => {
    const host = await launchEchoHost();
    const harness = await realEdge(host.ready);
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const refused = await edgeRequest(harness.port, "/api/health", {});
      expect(refused.status).toBe(401);
      expect(refused.body.toString()).not.toContain(harness.endpoint.secret);
      client.write(
        "GET /headers HTTP/1.1\r\n" +
          "Host: origin.example:8443\r\n" +
          `Authorization: Bearer ${token}\r\n` +
          `Cookie: ${COOKIE_NAME}=${token}; app=keep\r\n` +
          "X-OMB-Loopback: forged\r\n" +
          "x-omb-loopback: also-forged\r\n" +
          "X-Omb-LoopBack: third-forged\r\n" +
          "X-Forwarded-For: 203.0.113.9\r\n" +
          "X-Forwarded-Host: spoofed.example\r\n" +
          "X-Forwarded-Proto: https\r\n" +
          "X-Real-IP: 203.0.113.10\r\n" +
          "Forwarded: for=203.0.113.11;proto=https\r\n" +
          "X-Forwarded-User: admin\r\n" +
          "X-User: admin\r\n" +
          "X-Auth-Request-User: admin\r\n" +
          "Connection: close\r\n" +
          "\r\n",
      );
      const reply = await client.readResponse(10_000, "origin header echo");
      expect(reply.status).toBe(200);
      const seen = JSON.parse(reply.body.toString("utf8")) as {
        method: string;
        url: string;
        rawHeaders: string[];
      };
      const headers = headerMap(seen.rawHeaders);

      expect(seen.method).toBe("GET");
      expect(seen.url).toBe("/headers");
      expect(headers.get("x-omb-loopback")).toEqual([harness.endpoint.secret]);
      for (const forged of ["forged", "also-forged", "third-forged"]) {
        expect(seen.rawHeaders).not.toContain(forged);
      }
      expect(headers.get("x-forwarded-for")).toEqual(["127.0.0.1"]);
      expect(headers.get("x-forwarded-host")).toEqual(["origin.example:8443"]);
      expect(headers.get("x-forwarded-proto")).toEqual(["http"]);
      expect(headers.has("x-real-ip")).toBe(false);
      expect(headers.has("forwarded")).toBe(false);
      expect(headers.has("x-forwarded-user")).toBe(false);
      expect(headers.has("x-user")).toBe(false);
      expect(headers.has("x-auth-request-user")).toBe(false);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.get("cookie")).toEqual(["app=keep"]);
      expect(headers.get("host")).toEqual(["origin.example:8443"]);
      expect(seen.rawHeaders).not.toContain("203.0.113.9");
      expect(seen.rawHeaders).not.toContain("203.0.113.10");
      expect(seen.rawHeaders).not.toContain("203.0.113.11");
      expect(seen.rawHeaders).not.toContain("spoofed.example");
      expect(seen.rawHeaders).not.toContain("admin");
      expect(seen.rawHeaders).not.toContain(token);
      await withTimeout(client.closed, 10_000, "connection closed after header echo");
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0, 10_000);
    } finally {
      await client.close();
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: HTTP/1.1 keep-alive", () => {
  it("serves several requests in sequence on one browser TCP connection without crossing responses", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const auth = `Authorization: Bearer ${token}\r\n`;

      client.write(`GET /api/health HTTP/1.1\r\nHost: origin\r\n${auth}Connection: keep-alive\r\n\r\n`);
      const first = await client.readResponse(10_000, "first keep-alive response");
      expect(first.status).toBe(200);
      expect(first.headers["transfer-encoding"]).toBe("chunked");
      expect(first.headers["connection"]).not.toBe("close");
      expect(JSON.parse(first.body.toString())).toEqual({ ok: true });

      client.write(`GET /bytes?n=64 HTTP/1.1\r\nHost: origin\r\n${auth}Connection: keep-alive\r\n\r\n`);
      const second = await client.readResponse(10_000, "second keep-alive response");
      expect(second.status).toBe(200);
      expect(second.headers["content-length"]).toBe("64");
      expect(second.body).toHaveLength(64);
      expect(second.body[0]).toBe(0);
      expect(second.body[10]).toBe(10);
      expect(second.body[63]).toBe(63 % 251);

      client.write(`POST /echo HTTP/1.1\r\nHost: origin\r\n${auth}Content-Length: 5\r\nConnection: keep-alive\r\n\r\nhello`);
      const third = await client.readResponse(10_000, "third keep-alive response");
      expect(third.status).toBe(200);
      expect(third.headers["transfer-encoding"]).toBe("chunked");
      expect(third.body.toString()).toBe("hello");

      client.write(`GET /api/health HTTP/1.1\r\nHost: origin\r\n${auth}Connection: keep-alive\r\n\r\n`);
      const fourth = await client.readResponse(10_000, "fourth keep-alive response");
      expect(fourth.status).toBe(200);
      expect(JSON.parse(fourth.body.toString())).toEqual({ ok: true });
      expect(client.closedNow).toBe(false);

      await client.close();
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0, 10_000);
    } finally {
      await client.close();
      await harness.close();
    }
  });
});
describe("GW-206 browser channel: chunked upload", () => {
  it("forwards a multi-chunk Transfer-Encoding: chunked POST body to the fixture origin with identical bytes", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const payload = Buffer.alloc(100_000);
      for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 7 + 3) % 251;
      const sizes = [1, 255, 4096, 16_384, 65_537];
      client.write(
        `POST /upload HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\n` +
          "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
      );
      let offset = 0;
      for (const size of sizes) {
        client.write(chunkedPart(payload.subarray(offset, offset + size)));
        offset += size;
      }
      client.write(chunkedPart(payload.subarray(offset)));
      client.write("0\r\n\r\n");

      const reply = await client.readResponse(15_000, "upload response");
      expect(reply.status).toBe(200);
      const body = JSON.parse(reply.body.toString()) as { bytes: number; sha256: string };
      expect(body.bytes).toBe(payload.length);
      expect(body.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
    } finally {
      await client.close();
      await harness.close();
    }
  });

  it("keeps the upstream request chunked without inventing a content-length", async () => {
    const host = await launchEchoHost();
    const harness = await realEdge(host.ready);
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const payload = Buffer.from("chunked body through the edge");
      client.write(
        `POST /upload HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\n` +
          "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
      );
      client.write(chunkedPart(payload.subarray(0, 5)));
      client.write(chunkedPart(payload.subarray(5, 17)));
      client.write(chunkedPart(payload.subarray(17)));
      client.write("0\r\n\r\n");

      const reply = await client.readResponse(10_000, "origin upload echo");
      expect(reply.status).toBe(200);
      const seen = JSON.parse(reply.body.toString()) as {
        bytes: number;
        sha256: string;
        transferEncoding: string | null;
        contentLength: string | null;
      };
      expect(seen.bytes).toBe(payload.length);
      expect(seen.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(seen.transferEncoding).toBe("chunked");
      expect(seen.contentLength).toBeNull();
    } finally {
      await client.close();
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: chunked download", () => {
  it("streams a chunked origin response back to the browser in chunks before the upload finishes, with identical bytes", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const payload = Buffer.alloc(3 * 16_384);
      for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 13) % 251;

      client.write(
        `POST /echo HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\n` +
          "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
      );
      client.write(chunkedPart(payload.subarray(0, 16_384)));

      await client.waitFor(
        () => (client.buffer.includes(HEAD_END) ? true : null),
        10_000,
        "response head before the upload ends",
      );
      const head = client.peekHead();
      expect(head?.status).toBe(200);
      expect(head?.headers["transfer-encoding"]).toBe("chunked");
      expect(head?.headers["content-length"]).toBeUndefined();

      client.write(chunkedPart(payload.subarray(16_384, 32_768)));
      client.write(chunkedPart(payload.subarray(32_768)));
      client.write("0\r\n\r\n");

      const reply = await client.readResponse(15_000, "chunked echo response");
      expect(reply.status).toBe(200);
      expect(reply.headers["transfer-encoding"]).toBe("chunked");
      expect(reply.headers["content-length"]).toBeUndefined();
      expect(reply.body.equals(payload)).toBe(true);
    } finally {
      await client.close();
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: Range", () => {
  it("returns 206 with Content-Range and the exact byte slice for Range requests through the edge", async () => {
    const harness = await realEdge();
    try {
      const token = await signToken();
      const headers = { authorization: `Bearer ${token}` };

      const first = await edgeRequest(harness.port, "/bytes?n=64", { ...headers, range: "bytes=10-19" });
      expect(first.status).toBe(206);
      expect(first.headers["content-range"]).toBe("bytes 10-19/64");
      expect(first.headers["content-length"]).toBe("10");
      expect(first.headers["accept-ranges"]).toBe("bytes");
      expect(first.body).toHaveLength(10);
      expect([...first.body].every((byte, index) => byte === (10 + index) % 251)).toBe(true);

      const tail = await edgeRequest(harness.port, "/bytes?n=64", { ...headers, range: "bytes=60-" });
      expect(tail.status).toBe(206);
      expect(tail.headers["content-range"]).toBe("bytes 60-63/64");
      expect(tail.body).toHaveLength(4);
      expect([...tail.body].every((byte, index) => byte === (60 + index) % 251)).toBe(true);

      const full = await edgeRequest(harness.port, "/bytes?n=64", headers);
      expect(full.status).toBe(200);
      expect(full.headers["content-length"]).toBe("64");
      expect(full.body).toHaveLength(64);

      const unsatisfiable = await edgeRequest(harness.port, "/bytes?n=64", { ...headers, range: "bytes=99-100" });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers["content-range"]).toBe("bytes */64");
    } finally {
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: SSE", () => {
  it("streams text/event-stream events through the edge without buffering or aggregation", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      client.write(
        `GET /sse?events=3&size=6&gapMs=60 HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
      );
      const reply = await client.readResponse(15_000, "sse response");
      expect(reply.status).toBe(200);
      expect(reply.headers["content-type"]).toBe("text/event-stream");
      const text = reply.body.toString("latin1");
      expect(text.match(/^id: \d+$/gm)).toHaveLength(3);
      expect(text).toContain("data: aaaaaa");
      expect(text).toContain("data: bbbbbb");
      expect(text).toContain("data: cccccc");
      expect(text).toContain("event: end\ndata: {}\n\n");

      const dataChunks = client.chunks.filter((chunk) => chunk.data.includes("data:"));
      expect(dataChunks.length).toBeGreaterThanOrEqual(2);
      const firstChunk = dataChunks[0];
      expect(firstChunk).toBeDefined();
      expect(firstChunk!.data.toString("latin1")).not.toContain("event: end");
      const lastChunk = client.chunks[client.chunks.length - 1];
      expect(lastChunk).toBeDefined();
      expect(lastChunk!.at - firstChunk!.at).toBeGreaterThanOrEqual(60);
    } finally {
      await client.close();
      await harness.close();
    }
  });
});
describe("GW-206 browser channel: WebSocket upgrade", () => {
  it("upgrades with the configured cookie and echoes several frames including a large binary frame", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      const key = randomBytes(16).toString("base64");
      client.write(
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nCookie: ${COOKIE_NAME}=${token}\r\n\r\n`,
      );
      const head = await client.readHead(10_000, "websocket upgrade response");
      expect(head.status).toBe(101);
      expect(head.headers["upgrade"]).toBe("websocket");
      expect(head.headers["sec-websocket-accept"]).toBe(createHash("sha1").update(key + WS_GUID).digest("base64"));
      await waitFor(() => harness.session.activeStreams === 1, 10_000);

      const frames: Array<{ opcode: number; payload: Buffer }> = [
        { opcode: 0x1, payload: Buffer.from("hello edge") },
        { opcode: 0x2, payload: randomBytes(64) },
        { opcode: 0x1, payload: Buffer.from("x".repeat(300)) },
        { opcode: 0x2, payload: randomBytes(40_000) },
      ];
      for (const frame of frames) client.write(clientFrame(frame.opcode, frame.payload));
      for (const frame of frames) {
        const echoed = await client.readFrame(15_000, "echoed websocket frame");
        expect(echoed.opcode).toBe(0x2);
        expect(echoed.payload.equals(frame.payload)).toBe(true);
      }

      client.write(clientFrame(0x8, Buffer.from([0x03, 0xe8])));
      const closing = await client.readFrame(10_000, "websocket close frame");
      expect(closing.opcode).toBe(0x8);
      await withTimeout(client.closed, 10_000, "websocket socket closed");
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0, 10_000);
    } finally {
      await client.close();
      await harness.close();
    }
  });

  it("rejects an upgrade without credentials with 401 and opens no stream", async () => {
    const harness = await realEdge();
    const client = await RawClient.open(harness.port);
    try {
      const key = randomBytes(16).toString("base64");
      client.write(
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          "X-Forwarded-User: user-alice\r\nX-User: user-alice\r\n\r\n",
      );
      const reply = await client.readResponse(10_000, "rejected upgrade response");
      expect(reply.status).toBe(401);
      expect(reply.body.toString()).toBe('{"error":"unauthorized"}');
      await withTimeout(client.closed, 10_000, "rejected upgrade socket closed");
      await delay(50);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.bridge.connections).toBe(0);
    } finally {
      await client.close();
      await harness.close();
    }
  });
});

describe("GW-206 browser channel: disconnect cleanup", () => {
  it("closes in-flight HTTP and WebSocket proxies and reclaims bridge connections when the host session ends", async () => {
    const fixture = await launchFixture();
    const harness = await realEdge(fixture.ready);
    const hanging = await RawClient.open(harness.port);
    const ws = await RawClient.open(harness.port);
    try {
      const token = await signToken();
      hanging.write(`GET /hang HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
      await hanging.waitFor(
        () => (hanging.buffer.includes("data: start") ? true : null),
        10_000,
        "first event from /hang",
      );

      const key = randomBytes(16).toString("base64");
      ws.write(
        "GET /ws HTTP/1.1\r\nHost: origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          `Cookie: ${COOKIE_NAME}=${token}\r\n\r\n`,
      );
      const head = await ws.readHead(10_000, "websocket upgrade response");
      expect(head.status).toBe(101);

      await waitFor(() => harness.session.activeStreams >= 2, 10_000);
      expect(harness.bridge.connections).toBeGreaterThanOrEqual(2);

      const exited = new Promise<void>((resolve) => {
        if (fixture.child.exitCode !== null) return resolve();
        fixture.child.once("exit", () => resolve());
      });
      fixture.child.kill("SIGTERM");

      await withTimeout(harness.session.closed, 15_000, "session closed");
      await withTimeout(exited, 15_000, "fixture exited");
      await withTimeout(hanging.closed, 15_000, "in-flight hanging request closed");
      await withTimeout(ws.closed, 15_000, "in-flight websocket closed");
      await waitFor(() => harness.session.activeStreams === 0, 15_000);
      await waitFor(() => harness.bridge.connections === 0, 15_000);
      expect(harness.bridge.connections).toBe(0);
    } finally {
      await hanging.close();
      await ws.close();
      await harness.close();
    }
  }, 120_000);

  it("answers the next keep-alive request with the 503 reconnect page after the host stops, then resumes with the same cookie", async () => {
    const first = await launchFixture();
    const config = configFor(first.ready);
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const running = await startGateway(config, (event, fields) => events.push({ event, fields }));
    const port = running.edge.port;
    const client = await RawClient.open(port);
    try {
      const token = await signToken();
      const cookie = `${COOKIE_NAME}=${token}`;
      // 60 s: under a loaded full-suite run the fixture host and the first dial can take far longer than standalone.
      await waitForHttp(port, "/api/health", { cookie }, 200, 60_000);

      client.write(`GET /api/health HTTP/1.1\r\nHost: edge.test\r\nCookie: ${cookie}\r\nConnection: keep-alive\r\n\r\n`);
      const online = await client.readResponse(10_000, "online response on keep-alive connection");
      expect(online.status).toBe(200);
      expect(JSON.parse(online.body.toString())).toEqual({ ok: true });

      const exited = new Promise<void>((resolve) => {
        if (first.child.exitCode !== null) return resolve();
        first.child.once("exit", () => resolve());
      });
      first.child.kill("SIGTERM");
      await waitFor(() => running.runtime.status().state !== "open", 15_000);

      client.write(`GET /api/health HTTP/1.1\r\nHost: edge.test\r\nCookie: ${cookie}\r\nConnection: keep-alive\r\n\r\n`);
      const offline = await client.readResponse(10_000, "reconnect page on the reused connection");
      expect(offline.status).toBe(503);
      expect(offline.headers["content-type"]).toContain("text/html");
      expect(offline.headers["retry-after"]).toBe("2");
      expect(offline.headers["content-length"]).toBeDefined();
      const body = offline.body.toString("utf8");
      expect(body).toContain(RECONNECT_TEXT);
      expect(body).toContain(RETRY_TEXT);
      for (const leak of [token, b64u(config.secrets.psk), first.url, "1006", "ECONNREFUSED", "SessionClosed"]) {
        expect(body).not.toContain(leak);
      }

      const fixturePort = new URL(first.url).port;
      await withTimeout(exited, 15_000, "first fixture exited");
      await launchFixture(fixturePort);
      await waitForHttp(port, "/api/health", { cookie }, 200, 30_000);

      const resumed = await edgeRequest(port, "/api/health", { cookie });
      expect(resumed.status).toBe(200);
      expect(JSON.parse(resumed.body.toString())).toEqual({ ok: true });

      expect(JSON.stringify(events)).not.toContain(token);
      expect(JSON.stringify(events)).not.toContain(b64u(config.secrets.psk));
    } finally {
      await client.close();
      await running.stop();
    }
  }, 60_000);
});