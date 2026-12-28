// GW-701 security negative suite: cross-tenant isolation, forged identity headers, loopback secret forgery,
// cross-tenant host-agent certificates, secret searches across CLI/logs/argv/DB/backups and (opt-in) real sandbox
// egress and filesystem isolation. No KVM for the default suite; every credential is generated per run and every
// file lives in os.tmpdir().
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  connect,
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT, type JWTPayload } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { b64u, credentialHash, fromB64u, keyId, psk } from "../../src/e2e/credentials.ts";
import { TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { dial } from "../../src/e2e/phone.ts";
import type { E2ESession } from "../../src/e2e/session.ts";
import { BACKUP_MANIFEST_FILE, backupController, findPlaintextSecrets, listBackupFiles } from "../../src/gateway/backup.ts";
import { LoopbackOriginBridge, type BridgeEndpoint, type BridgeSession } from "../../src/gateway/bridge.ts";
import { parseConfig, summarize, type GatewayConfig } from "../../src/gateway/config.ts";
import { listenEdge, type ListeningEdgeServer } from "../../src/gateway/edge.ts";
import { listenHealth } from "../../src/gateway/health.ts";
import {
  createHostAgentServer,
  HOST_AGENT_ROUTES,
  type HostAgentAuditEvent,
  type HostAgentServer,
} from "../../src/gateway/host-agent.ts";
import { jsonLog, startGateway } from "../../src/gateway/main.ts";
import {
  createArgs,
  MicrosandboxProvider,
  msbRunner,
  type CommandRunner,
} from "../../src/gateway/microsandbox.ts";
import { provisionDevice, runProvisionCli } from "../../src/gateway/provision.ts";
import { Reconciler } from "../../src/gateway/reconcile.ts";
import { GatewayRuntime, type PhoneSession } from "../../src/gateway/runtime.ts";
import {
  egressRules,
  FakeSandboxProvider,
  sandboxName,
  type SandboxSpec,
} from "../../src/gateway/sandbox.ts";
import { GatewayStateDb, StateSecretError, verifyStateDb } from "../../src/gateway/state-db.ts";
import { initialStatus, renderMetrics, shortLabel, type GatewayStatus } from "../../src/gateway/status.ts";

const SERVER = fileURLToPath(new URL("../../src/e2e/interop-server.ts", import.meta.url));
const ISSUER = "https://control-plane.example.test";
const COOKIE_NAME = "omb_gw";

// DATA_DIR is frozen when the gateway modules load; point the provision CLI and default state paths at a throwaway
// directory before the static imports above are evaluated.
const isolatedDataDir = vi.hoisted(() => {
  const base = process.env.TEMP ?? process.env.TMPDIR ?? "/tmp";
  const dir = `${base}/omb-gw701-data-${process.pid}-${Date.now()}`;
  process.env.OMB_COMPANION_DIR = dir;
  return dir;
});

const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

const specFor = (identityId: string, edgePort = 8080): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort,
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await delay(20);
  }
}

interface Ready {
  direct: string;
  k: string;
  deviceToken: string;
}

interface Fixture {
  child: ChildProcess;
  ready: Ready;
}

const children: ChildProcess[] = [];
let fixtureA: Fixture;
let fixtureB: Fixture;

function launchFixture(): Promise<Fixture> {
  const child = spawn(process.execPath, [SERVER, "--port", "0"], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  return new Promise<Fixture>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("interop server did not become ready")), 20_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n").find((candidate) => candidate.startsWith("{"));
      if (!line || !out.includes("\n")) return;
      clearTimeout(timer);
      resolve({ child, ready: JSON.parse(line) as Ready });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`interop server exited ${String(code)}`));
    });
  });
}

interface Identity {
  readonly identityId: string;
  readonly tenant: string;
  readonly signing: KeyObject;
  readonly publicPem: string;
}

function makeIdentity(identityId: string, tenant: string): Identity {
  const pair = generateKeyPairSync("ed25519");
  return {
    identityId,
    tenant,
    signing: pair.privateKey,
    publicPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const identityA = makeIdentity("web-alice", "tenant-a");
const identityB = makeIdentity("web-bob", "tenant-b");

function withPsk(fixture: Fixture, identity: Identity, pskB64: string, overrides: Record<string, unknown> = {}): GatewayConfig {
  return parseConfig({
    v: 1,
    identityId: identity.identityId,
    deviceId: `dev_${identity.identityId}`,
    hostUrl: fixture.ready.direct,
    remoteStatic: fixture.ready.k,
    psk: pskB64,
    app: "web-gateway/0.1.0",
    edge: { host: "127.0.0.1", port: 0 },
    health: { host: "127.0.0.1", port: 0 },
    auth: { issuer: ISSUER, publicKey: identity.publicPem, tenant: identity.tenant, cookieName: COOKIE_NAME },
    ...overrides,
  });
}

function derivedPsk(fixture: Fixture): string {
  const remoteStatic = fromB64u(fixture.ready.k);
  if (!remoteStatic) throw new Error("fixture key is not base64url");
  return psk(credentialHash(fixture.ready.deviceToken), keyId(remoteStatic)).toString("base64url");
}

function configFor(fixture: Fixture, identity: Identity, overrides: Record<string, unknown> = {}): GatewayConfig {
  return withPsk(fixture, identity, derivedPsk(fixture), overrides);
}

async function signToken(identity: Identity, over: Record<string, unknown> = {}, key: KeyObject = identity.signing): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: identity.identityId,
    sub: `user-${identity.identityId}`,
    tid: identity.tenant,
    iat: now,
    exp: now + 300,
    jti: randomBytes(12).toString("hex"),
    ...over,
  } as JWTPayload)
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
    .sign(key);
}

function dialTo(fixture: Fixture): Promise<E2ESession<never>> {
  const remoteStatic = fromB64u(fixture.ready.k);
  if (!remoteStatic) throw new Error("fixture key is not base64url");
  return dial({
    url: fixture.ready.direct,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic,
    psk: psk(credentialHash(fixture.ready.deviceToken), keyId(remoteStatic)),
    app: "web-gateway/test",
    pingIntervalMs: 200,
    pingTimeoutMs: 1_000,
  });
}

const openStatus = (): GatewayStatus => ({ ...initialStatus(0), state: "open" });

type LogFn = (event: string, fields?: Record<string, unknown>) => void;

interface RealEdge {
  readonly session: E2ESession<never>;
  readonly bridge: LoopbackOriginBridge;
  readonly edge: ListeningEdgeServer;
  readonly port: number;
  readonly endpoint: BridgeEndpoint;
  close(): Promise<void>;
}

async function realEdgeFor(fixture: Fixture, identity: Identity, log?: LogFn): Promise<RealEdge> {
  const session = await dialTo(fixture);
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 300 });
  const endpoint = await bridge.start(session as unknown as BridgeSession);
  const edge = await listenEdge({
    config: configFor(fixture, identity),
    status: openStatus,
    endpoint: () => bridge.endpoint,
    ...(log ? { log } : {}),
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

function rawRoundTrip(port: number, request: string, ms = 10_000): Promise<{ data: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ data: Buffer.concat(chunks) });
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw request timed out"));
    }, ms);
    socket.on("error", (error) => {
      if (settled) return;
      if (chunks.length > 0) finish();
      else {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    socket.once("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", finish);
    socket.once("close", finish);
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

function expectClosed(port: number, send: (socket: Socket) => void, ms = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connection stayed open"));
    }, ms);
    socket.on("error", () => {});
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect", () => send(socket));
  });
}

function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? "").toLowerCase() === name) values.push(rawHeaders[index + 1] ?? "");
  }
  return values;
}

function headPairs(head: string): string[] {
  const pairs: string[] = [];
  for (const line of head.split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    pairs.push(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return pairs;
}

function upgradeHeadText(path: string, headers: Record<string, string>): string {
  const lines = [
    `GET ${path} HTTP/1.1`,
    "Host: origin",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
    "Sec-WebSocket-Version: 13",
  ];
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

function upgradeRequest(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; head: string; body: string }> {
  return rawRoundTrip(port, upgradeHeadText(path, headers)).then(({ data }) => {
    const text = data.toString("latin1");
    const [head = "", ...rest] = text.split("\r\n\r\n");
    const match = /^HTTP\/1\.1 (\d{3})/.exec(head);
    return { status: match ? Number(match[1]) : 0, head, body: rest.join("\r\n\r\n") };
  });
}

interface OriginRecord {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  rawHeaders: readonly string[];
  body: string;
}

interface MarkerOrigin {
  port: number;
  requests: OriginRecord[];
  close(): Promise<void>;
}

async function markerOrigin(owner: string): Promise<MarkerOrigin> {
  const requests: OriginRecord[] = [];
  const server = createHttpServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const body = JSON.stringify({ owner, method: req.method, url: req.url });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface OriginEdge {
  readonly bridge: LoopbackOriginBridge;
  readonly edge: ListeningEdgeServer;
  readonly port: number;
  readonly endpoint: BridgeEndpoint;
  close(): Promise<void>;
}

async function edgeOntoOrigin(config: GatewayConfig, originPort: number, log?: LogFn): Promise<OriginEdge> {
  const session: BridgeSession = {
    closed: new Promise<number>(() => {}),
    openStream: () => connect({ host: "127.0.0.1", port: originPort }),
  };
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 300 });
  const endpoint = await bridge.start(session);
  const edge = await listenEdge({
    config,
    status: openStatus,
    endpoint: () => bridge.endpoint,
    ...(log ? { log } : {}),
  });
  return {
    bridge,
    edge,
    port: edge.port,
    endpoint,
    close: async () => {
      await edge.close();
      await bridge.close();
    },
  };
}

interface RawTrap {
  port: number;
  heads: string[];
  close(): Promise<void>;
}

function rawTrap(): Promise<RawTrap> {
  const heads: string[] = [];
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      if (heads.length === 0 && buffer.includes("\r\n\r\n")) {
        heads.push(buffer);
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        heads,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function assertNoNeedles(label: string, data: string | Buffer, needles: readonly string[]): void {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  needles.forEach((needle, index) => {
    expect(bytes.indexOf(Buffer.from(needle, "utf8")), `${label} contains secret needle #${index}`).toBe(-1);
  });
}

function captureStream(stream: NodeJS.WriteStream, sink: string[]): () => void {
  const original = stream.write;
  const wrapper = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    sink.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const bound = (original as unknown as (...args: unknown[]) => boolean).bind(stream);
    return typeof encodingOrCallback === "function"
      ? bound(chunk, encodingOrCallback)
      : bound(chunk, encodingOrCallback, callback);
  }) as typeof stream.write;
  stream.write = wrapper;
  return () => {
    stream.write = original;
  };
}
async function captureProcessOutput<T>(fn: () => Promise<T> | T): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const restoreOut = captureStream(process.stdout, out);
  const restoreErr = captureStream(process.stderr, err);
  try {
    const result = await fn();
    return { result, stdout: out.join(""), stderr: err.join("") };
  } finally {
    restoreOut();
    restoreErr();
  }
}
interface ConsoleCapture {
  readonly lines: { readonly stdout: string[]; readonly stderr: string[] };
  restore(): void;
}

function captureConsole(): ConsoleCapture {
  const originalLog = console.log;
  const originalError = console.error;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const record = (sink: string[]) => (...args: unknown[]): void => {
    sink.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  console.log = record(stdout);
  console.error = record(stderr);
  return {
    lines: { stdout, stderr },
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

interface PemPair {
  readonly cert: string;
  readonly key: string;
}

interface AgentCertificates {
  readonly dir: string;
  readonly ca: string;
  readonly server: PemPair;
  readonly controllerA: PemPair;
  readonly controllerB: PemPair;
  readonly otherCaControllerB: PemPair;
  readonly serverAuthClient: PemPair;
}

function findOpenssl(): string {
  const configured = process.env.OMB_OPENSSL_BIN;
  const candidates = [
    ...(configured ? [configured] : []),
    "openssl",
    "C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "/usr/bin/openssl",
  ];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  throw new Error("openssl was not found; install OpenSSL 3.x or set OMB_OPENSSL_BIN");
}

function createAgentCertificates(dir: string): AgentCertificates {
  const openssl = findOpenssl();
  const at = (name: string): string => join(dir, name);
  const run = (...args: string[]): void => {
    try {
      execFileSync(openssl, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr?.toString("utf8")?.trim();
      throw new Error(`openssl ${args[0] ?? ""} failed: ${stderr || String(error)}`);
    }
  };
  const newKey = (name: string): string => {
    const path = at(`${name}.key`);
    run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path);
    return path;
  };
  const pem = (name: string, kind: "key" | "crt"): string => readFileSync(at(`${name}.${kind}`), "utf8");
  const makeCa = (name: string): void => {
    const keyPath = newKey(name);
    run(
      "req", "-x509", "-key", keyPath, "-out", at(`${name}.crt`), "-days", "2", "-subj", `/CN=omb-gw701-${name}`,
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    );
  };
  const makeLeaf = (name: string, caName: string, subject: string, usage: string, san: string): PemPair => {
    const keyPath = newKey(name);
    const csrPath = at(`${name}.csr`);
    run("req", "-new", "-key", keyPath, "-subj", `/CN=${subject}`, "-out", csrPath);
    const extPath = at(`${name}.ext`);
    writeFileSync(
      extPath,
      [
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature",
        `extendedKeyUsage=${usage}`,
        `subjectAltName=${san}`,
      ].join("\n") + "\n",
      "utf8",
    );
    run(
      "x509", "-req", "-in", csrPath, "-CA", at(`${caName}.crt`), "-CAkey", at(`${caName}.key`), "-CAcreateserial",
      "-out", at(`${name}.crt`), "-extfile", extPath, "-days", "2",
    );
    return { cert: pem(name, "crt"), key: pem(name, "key") };
  };
  makeCa("ca");
  makeCa("other-ca");
  return {
    dir,
    ca: pem("ca", "crt"),
    server: makeLeaf("server", "ca", "localhost", "serverAuth", "DNS:localhost,IP:127.0.0.1"),
    controllerA: makeLeaf("controller-a", "ca", "controller-a", "clientAuth", "DNS:controller-a"),
    controllerB: makeLeaf("controller-b", "ca", "controller-b", "clientAuth", "DNS:controller-b"),
    otherCaControllerB: makeLeaf("other-ca-controller-b", "other-ca", "controller-b", "clientAuth", "DNS:controller-b"),
    serverAuthClient: makeLeaf("server-auth-client", "ca", "controller-b", "serverAuth", "DNS:controller-b"),
  };
}

let certDir = "";
let certs: AgentCertificates;
const openAgents: HostAgentServer[] = [];

beforeAll(async () => {
  fixtureA = await launchFixture();
  fixtureB = await launchFixture();
  certDir = mkdtempSync(join(tmpdir(), "omb-gw701-certs-"));
  certs = createAgentCertificates(certDir);
});

afterEach(async () => {
  for (const agent of openAgents.splice(0)) await agent.close();
});

afterAll(() => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
  if (certDir !== "" && certDir.startsWith(tmpdir())) {
    rmSync(certDir, { recursive: true, force: true });
  }
  if (isolatedDataDir.startsWith(tmpdir())) rmSync(isolatedDataDir, { recursive: true, force: true });
});

interface AgentReply {
  status: number;
  text: string;
}

function agentRequest(
  baseUrl: string,
  path: string,
  options: { body?: string; cert?: PemPair; omitClientCert?: boolean; rejectUnauthorized?: boolean } = {},
): Promise<AgentReply> {
  return new Promise<AgentReply>((resolve, reject) => {
    const base = new URL(baseUrl);
    const body = options.body === undefined ? Buffer.alloc(0) : Buffer.from(options.body, "utf8");
    const pair = options.cert ?? certs.controllerA;
    const request = httpsRequest(
      {
        host: base.hostname,
        port: Number(base.port),
        path,
        method: "POST",
        agent: false,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        ca: certs.ca,
        ...(options.omitClientCert ? {} : { cert: pair.cert, key: pair.key }),
        headers: { "content-type": "application/json", "content-length": String(body.length) },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

async function settleAgentCall(makeCall: () => Promise<AgentReply>): Promise<{ reply?: AgentReply; error?: unknown }> {
  try {
    return { reply: await makeCall() };
  } catch (error) {
    return { error };
  }
}

function expectAgentRejected(settled: { reply?: AgentReply; error?: unknown }): void {
  if (settled.reply !== undefined) {
    expect([401, 403]).toContain(settled.reply.status);
    expect(settled.reply.text).not.toMatch(/BEGIN |PRIVATE KEY|MII[A-Za-z0-9+/]{20,}/);
  } else {
    expect(settled.error).toBeDefined();
  }
}
describe("GW-701 cross-tenant isolation", () => {
  it("rejects identity A's valid JWT and cookie on identity B's edge for HTTP and WebSocket upgrade, in both directions, without a stream", async () => {
    const edgeA = await realEdgeFor(fixtureA, identityA);
    const edgeB = await realEdgeFor(fixtureB, identityB);
    try {
      const tokenA = await signToken(identityA);
      const tokenB = await signToken(identityB);
      const directions = [
        { label: "A token on B edge", target: edgeB, foreign: tokenA },
        { label: "B token on A edge", target: edgeA, foreign: tokenB },
      ] as const;
      for (const direction of directions) {
        for (const headers of [
          { authorization: `Bearer ${direction.foreign}` },
          { cookie: `${COOKIE_NAME}=${direction.foreign}` },
        ] as Array<Record<string, string>>) {
          const reply = await edgeRequest(direction.target.port, "/api/health", headers);
          expect([401, 403], direction.label).toContain(reply.status);
          expect(reply.body.toString(), direction.label).toBe('{"error":"unauthorized"}');
          expect(reply.headers["content-type"], direction.label).toBe("application/json; charset=utf-8");
          expect(reply.body.toString(), direction.label).not.toMatch(/signature|audience|tenant|expired|invalid/i);
          if (reply.status === 401) {
            expect(reply.headers["www-authenticate"], direction.label).toBe('Bearer realm="openmausbot-web-gateway"');
          }
        }
        const upgrade = await upgradeRequest(direction.target.port, "/ws", {
          Authorization: `Bearer ${direction.foreign}`,
        });
        expect([401, 403], direction.label).toContain(upgrade.status);
        expect(upgrade.body, direction.label).toBe('{"error":"unauthorized"}');
        expect(upgrade.head, direction.label).not.toContain("101");
      }
      await delay(80);
      expect(edgeB.session.activeStreams).toBe(0);
      expect(edgeB.bridge.connections).toBe(0);
      expect(edgeA.session.activeStreams).toBe(0);
      expect(edgeA.bridge.connections).toBe(0);

      const ownA = await edgeRequest(edgeA.port, "/api/health", { authorization: `Bearer ${tokenA}` });
      const ownB = await edgeRequest(edgeB.port, "/api/health", { authorization: `Bearer ${tokenB}` });
      expect(ownA.status).toBe(200);
      expect(ownB.status).toBe(200);
      expect(JSON.parse(ownA.body.toString())).toEqual({ ok: true });
      expect(JSON.parse(ownB.body.toString())).toEqual({ ok: true });
      await waitFor(() => edgeA.session.activeStreams === 0 && edgeA.bridge.connections === 0);
      await waitFor(() => edgeB.session.activeStreams === 0 && edgeB.bridge.connections === 0);
    } finally {
      await edgeA.close();
      await edgeB.close();
    }
  });

  it("rejects a same-issuer token for another identity or tenant with 401/403 and the one refusal body, accepting only its own audience", async () => {
    const shared = generateKeyPairSync("ed25519");
    const sharedPem = shared.publicKey.export({ type: "spki", format: "pem" }).toString();
    const authFor = (identity: Identity) => ({
      auth: { issuer: ISSUER, publicKey: sharedPem, tenant: identity.tenant, cookieName: COOKIE_NAME },
    });
    const originA = await markerOrigin("origin-a");
    const originB = await markerOrigin("origin-b");
    const edgeA = await edgeOntoOrigin(configFor(fixtureA, identityA, authFor(identityA)), originA.port);
    const edgeB = await edgeOntoOrigin(configFor(fixtureB, identityB, authFor(identityB)), originB.port);
    try {
      const tokenA = await signToken(identityA, {}, shared.privateKey);
      const cases: Array<{ name: string; token: string; status: number }> = [
        { name: "B's own token on A (tenant first)", token: await signToken(identityB, {}, shared.privateKey), status: 403 },
        { name: "wrong tenant, A audience on A", token: await signToken(identityA, { tid: "tenant-b" }, shared.privateKey), status: 403 },
        { name: "wrong audience, A tenant on A", token: await signToken(identityA, { aud: "web-bob" }, shared.privateKey), status: 401 },
      ];
      for (const entry of cases) {
        const reply = await edgeRequest(edgeA.port, "/whoami", { authorization: `Bearer ${entry.token}` });
        expect(reply.status, entry.name).toBe(entry.status);
        expect(reply.body.toString(), entry.name).toBe('{"error":"unauthorized"}');
      }
      const foreignUpgrade = await upgradeRequest(edgeA.port, "/ws", {
        Authorization: `Bearer ${await signToken(identityB, {}, shared.privateKey)}`,
      });
      expect(foreignUpgrade.status).toBe(403);
      expect(foreignUpgrade.body).toBe('{"error":"unauthorized"}');
      expect(foreignUpgrade.head).not.toContain("101");
      const foreignOnB = await edgeRequest(edgeB.port, "/whoami", { authorization: `Bearer ${tokenA}` });
      expect(foreignOnB.status).toBe(403);
      expect(originA.requests).toHaveLength(0);
      expect(originB.requests).toHaveLength(0);

      const ownA = await edgeRequest(edgeA.port, "/whoami", { authorization: `Bearer ${tokenA}` });
      expect(ownA.status).toBe(200);
      expect(JSON.parse(ownA.body.toString())).toMatchObject({ owner: "origin-a" });
      expect(originA.requests).toHaveLength(1);
      expect(originB.requests).toHaveLength(0);
    } finally {
      await edgeA.close();
      await edgeB.close();
      await originA.close();
      await originB.close();
    }
  });

  it("refuses A's token on B's edge even when Host, forwarding headers or path aliases name B", async () => {
    const edgeA = await realEdgeFor(fixtureA, identityA);
    const edgeB = await realEdgeFor(fixtureB, identityB);
    try {
      const tokenA = await signToken(identityA);
      const hostVariants = ["localhost", "127.0.0.1", "web-bob.internal", "B.internal", "web-bob", "tenant-b"];
      for (const host of hostVariants) {
        const reply = await edgeRequest(edgeB.port, "/api/health", {
          host,
          authorization: `Bearer ${tokenA}`,
          "x-forwarded-host": "web-bob",
          "x-forwarded-user": "web-bob",
          "x-user": "web-bob",
          forwarded: "for=web-bob;proto=https",
        });
        expect(reply.status, host).toBe(401);
        expect(reply.body.toString(), host).toBe('{"error":"unauthorized"}');
      }
      const pathVariants = [
        "/api/health",
        "/../web-bob/api/health",
        "//web-bob/api/health",
        "/api/health?identity=web-bob",
        "http://web-bob/api/health",
      ];
      for (const path of pathVariants) {
        const reply = await rawRoundTrip(
          edgeB.port,
          `GET ${path} HTTP/1.1\r\nHost: web-bob.internal\r\nAuthorization: Bearer ${tokenA}\r\nConnection: close\r\n\r\n`,
        );
        const text = reply.data.toString("latin1");
        const status = /^HTTP\/1\.1 (\d{3})/.exec(text);
        expect(status ? Number(status[1]) : 0, path).toBe(401);
        expect(text, path).toContain('{"error":"unauthorized"}');
        expect(text, path).not.toContain('{"ok":true}');
      }
      await delay(80);
      expect(edgeB.session.activeStreams).toBe(0);
      expect(edgeB.bridge.connections).toBe(0);

      const own = await edgeRequest(edgeA.port, "/api/health", {
        host: "web-bob.internal",
        authorization: `Bearer ${tokenA}`,
      });
      expect(own.status).toBe(200);
      await waitFor(() => edgeA.session.activeStreams === 0 && edgeA.bridge.connections === 0);
    } finally {
      await edgeA.close();
      await edgeB.close();
    }
  });
});

describe("GW-701 Host and forwarding headers are not identity", () => {
  it("serves each gateway only its own origin for any Host and strips forged forwarding and identity headers", async () => {
    const originA = await markerOrigin("origin-a");
    const originB = await markerOrigin("origin-b");
    const edgeA = await edgeOntoOrigin(configFor(fixtureA, identityA), originA.port);
    const edgeB = await edgeOntoOrigin(configFor(fixtureB, identityB), originB.port);
    try {
      const tokenA = await signToken(identityA);
      const tokenB = await signToken(identityB);
      const hosts = ["localhost", "127.0.0.1", "B.internal", "web-bob.internal", "web-bob"];
      for (const host of hosts) {
        const reply = await edgeRequest(edgeA.port, "/whoami", {
          host,
          authorization: `Bearer ${tokenA}`,
          "x-forwarded-host": "web-bob.internal",
          "x-forwarded-user": "web-bob",
          "x-user": "web-bob",
          "x-auth-request-user": "web-bob",
          forwarded: "for=web-bob;proto=https",
        });
        expect(reply.status, host).toBe(200);
        expect(JSON.parse(reply.body.toString()).owner, host).toBe("origin-a");
      }
      for (const host of hosts) {
        const reply = await edgeRequest(edgeB.port, "/whoami", { host, authorization: `Bearer ${tokenB}` });
        expect(reply.status, host).toBe(200);
        expect(JSON.parse(reply.body.toString()).owner, host).toBe("origin-b");
      }
      expect(originA.requests).toHaveLength(hosts.length);
      expect(originB.requests).toHaveLength(hosts.length);
      const seen = originA.requests[0];
      expect(seen).toBeDefined();
      if (!seen) throw new Error("origin A saw no request");
      expect(seen.headers.host).toBe(hosts[0]);
      expect(seen.headers["x-forwarded-host"]).toBe(hosts[0]);
      expect(seen.headers["x-forwarded-for"]).toBe("127.0.0.1");
      expect(seen.headers["x-forwarded-proto"]).toBe("http");
      expect(seen.headers["x-forwarded-user"]).toBeUndefined();
      expect(seen.headers["x-user"]).toBeUndefined();
      expect(seen.headers["x-auth-request-user"]).toBeUndefined();
      expect(seen.headers.forwarded).toBeUndefined();
      expect(seen.headers.authorization).toBeUndefined();

      const beforeB = originB.requests.length;
      const forged = await edgeRequest(edgeB.port, "/whoami", {
        host: "web-bob.internal",
        authorization: `Bearer ${tokenA}`,
        "x-forwarded-host": "web-bob.internal",
        "x-forwarded-user": "web-bob",
        "x-user": "web-bob",
        "x-auth-request-user": "web-bob",
        forwarded: "for=web-bob",
      });
      expect(forged.status).toBe(401);
      expect(forged.body.toString()).toBe('{"error":"unauthorized"}');
      expect(originB.requests).toHaveLength(beforeB);
      expect(edgeB.bridge.connections).toBe(0);
    } finally {
      await edgeA.close();
      await edgeB.close();
      await originA.close();
      await originB.close();
    }
  });
});

describe("GW-701 forged X-OMB-Loopback", () => {
  it("closes direct bridge connections for forged, missing, malformed or duplicated loopback headers without opening a stream, and accepts only the real secret", async () => {
    const harness = await realEdgeFor(fixtureA, identityA);
    try {
      const secret = harness.endpoint.secret;
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const flipCase = (value: string): string => {
        const flipped = [...value]
          .map((char) => (char >= "a" && char <= "z" ? char.toUpperCase() : char >= "A" && char <= "Z" ? char.toLowerCase() : char))
          .join("");
        return flipped === value ? `${value}A` : flipped;
      };
      const head = (value: string): string =>
        `GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${value}\r\nConnection: close\r\n\r\n`;
      const caseVariants = [secret.toUpperCase(), secret.toLowerCase()].filter((value) => value !== secret);
      const forged: Array<{ name: string; text: string }> = [
        { name: "missing header", text: "GET /api/health HTTP/1.1\r\nHost: origin\r\nConnection: close\r\n\r\n" },
        { name: "wrong header name", text: "GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback2: secret\r\nConnection: close\r\n\r\n" },
        { name: "one byte short", text: head(secret.slice(0, -1)) },
        { name: "one byte long", text: head(`${secret}A`) },
        { name: "non-base64url", text: head("+".repeat(secret.length)) },
        ...caseVariants.map((value) => ({ name: "case variant", text: head(value) })),
        { name: "case flipped", text: head(flipCase(secret)) },
        { name: "extra token after the secret", text: head(`${secret} extra`) },
        { name: "space inside the secret", text: head(`${secret.slice(0, 21)} ${secret.slice(21)}`) },
        { name: "duplicated correct header", text: `GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret}\r\nX-OMB-Loopback: ${secret}\r\nConnection: close\r\n\r\n` },
        { name: "duplicated one wrong", text: `GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret}\r\nX-OMB-Loopback: forged\r\nConnection: close\r\n\r\n` },
        { name: "secret only in the request line", text: `GET /api/health?X-OMB-Loopback=${secret} HTTP/1.1\r\nHost: origin\r\nConnection: close\r\n\r\n` },
        { name: "oversized header head", text: head("a".repeat(20_000)) },
      ];
      for (const entry of forged) {
        await expectClosed(harness.endpoint.port, (socket) => socket.write(entry.text), 4_000);
      }
      await delay(80);
      expect(harness.session.activeStreams).toBe(0);
      await waitFor(() => harness.bridge.connections === 0);

      const valid = await rawRoundTrip(
        harness.endpoint.port,
        `GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret}\r\nConnection: close\r\n\r\n`,
      );
      const reply = valid.data.toString("latin1");
      expect(reply).toMatch(/^HTTP\/1\.1 200/);
      expect(reply).toContain('{"ok":true}');
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0);
    } finally {
      await harness.close();
    }
  });

  it("treats leading and trailing whitespace around a correct loopback secret as HTTP OWS, so only the real secret opens a stream", async () => {
    const harness = await realEdgeFor(fixtureA, identityA);
    try {
      const secret = harness.endpoint.secret;
      const padded = await rawRoundTrip(
        harness.endpoint.port,
        `GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback:   ${secret}   \r\nConnection: close\r\n\r\n`,
      );
      expect(padded.data.toString("latin1")).toMatch(/^HTTP\/1\.1 200/);
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0);
    } finally {
      await harness.close();
    }
  });

  it("strips client loopback headers at the edge and writes exactly one session secret on HTTP and WebSocket upgrade", async () => {
    const origin = await markerOrigin("edge-echo");
    const edge = await edgeOntoOrigin(configFor(fixtureA, identityA), origin.port);
    const trap = await rawTrap();
    const expectedSecret = randomBytes(32).toString("base64url");
    const upgradeEdge = await listenEdge({
      config: configFor(fixtureA, identityA),
      status: openStatus,
      endpoint: () => ({ port: trap.port, secret: expectedSecret }),
    });
    try {
      const token = await signToken(identityA);
      const reply = await rawRoundTrip(
        edge.port,
        "GET /headers HTTP/1.1\r\n" +
          "Host: origin.example\r\n" +
          `Authorization: Bearer ${token}\r\n` +
          "X-OMB-Loopback: forged-one\r\n" +
          "x-omb-loopback: forged-two\r\n" +
          "X-Omb-LoopBack: forged-three\r\n" +
          "Connection: close\r\n\r\n",
      );
      expect(reply.data.toString("latin1")).toMatch(/^HTTP\/1\.1 200/);
      const seen = origin.requests[0];
      expect(seen).toBeDefined();
      if (!seen) throw new Error("origin saw no request");
      expect(headerValues(seen.rawHeaders, "x-omb-loopback")).toEqual([edge.endpoint.secret]);
      const httpText = seen.rawHeaders.join("\r\n");
      for (const forged of ["forged-one", "forged-two", "forged-three"]) expect(httpText).not.toContain(forged);
      expect(httpText).not.toContain(token);

      const socket = await connectLocal(upgradeEdge.port);
      const received: Buffer[] = [];
      const done = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("upgrade timed out")), 10_000);
        const check = (): void => {
          if (Buffer.concat(received).toString("latin1").includes("\r\n\r\n")) {
            clearTimeout(timer);
            resolve();
          }
        };
        socket.on("data", (chunk: Buffer) => {
          received.push(chunk);
          check();
        });
        socket.once("error", reject);
      });
      socket.write(
        upgradeHeadText("/ws", {
          Authorization: `Bearer ${token}`,
          "X-OMB-Loopback": "forged-upgrade",
          "x-omb-loopback": "forged-upgrade-2",
        }),
      );
      await done;
      expect(Buffer.concat(received).toString("latin1")).toContain("101 Switching Protocols");
      socket.destroy();
      await waitFor(() => trap.heads.length === 1);
      const trapHead = trap.heads[0] ?? "";
      expect(headerValues(headPairs(trapHead), "x-omb-loopback")).toEqual([expectedSecret]);
      expect(trapHead).not.toContain("forged-upgrade");
      expect(trapHead).not.toContain(token);
    } finally {
      await upgradeEdge.close();
      await trap.close();
      await edge.close();
      await origin.close();
    }
  });
});

describe("GW-701 host agent cross-tenant certificates", () => {
  it("rejects another identity's controller certificate, a wrong-CA certificate and no certificate for ensure/inspect, and never calls the provider", async () => {
    const providerA = new FakeSandboxProvider();
    const providerB = new FakeSandboxProvider();
    const auditA: HostAgentAuditEvent[] = [];
    const auditB: HostAgentAuditEvent[] = [];
    const agentA = createHostAgentServer({
      provider: providerA,
      tls: { key: certs.server.key, cert: certs.server.cert, ca: certs.ca },
      allowedClients: ["controller-a"],
      audit: (event) => auditA.push(event),
    });
    const agentB = createHostAgentServer({
      provider: providerB,
      tls: { key: certs.server.key, cert: certs.server.cert, ca: certs.ca },
      allowedClients: ["controller-b"],
      audit: (event) => auditB.push(event),
    });
    openAgents.push(agentA, agentB);
    const endpointA = await agentA.listen();
    const endpointB = await agentB.listen();
    const ensureBody = (identityId: string): string =>
      JSON.stringify({
        identityId,
        image: "omb-gateway@sha256:abc",
        egress: { host: "10.1.53.108", port: 8810 },
        edgePort: 8080,
      });
    const inspectBody = (identityId: string): string => JSON.stringify({ name: sandboxName(identityId) });

    const cases: Array<{ label: string; url: string; path: string; body: string; cert?: PemPair; omitClientCert?: boolean }> = [
      { label: "no certificate on B ensure", url: endpointB.url, path: HOST_AGENT_ROUTES.ensure, body: ensureBody(identityB.identityId), omitClientCert: true },
      { label: "no certificate on B inspect", url: endpointB.url, path: HOST_AGENT_ROUTES.inspect, body: inspectBody(identityA.identityId), omitClientCert: true },
      { label: "wrong CA on B ensure", url: endpointB.url, path: HOST_AGENT_ROUTES.ensure, body: ensureBody(identityB.identityId), cert: certs.otherCaControllerB },
      { label: "wrong CA on B inspect", url: endpointB.url, path: HOST_AGENT_ROUTES.inspect, body: inspectBody(identityA.identityId), cert: certs.otherCaControllerB },
      { label: "controller A certificate on B ensure", url: endpointB.url, path: HOST_AGENT_ROUTES.ensure, body: ensureBody(identityB.identityId), cert: certs.controllerA },
      { label: "controller A certificate on B inspect", url: endpointB.url, path: HOST_AGENT_ROUTES.inspect, body: inspectBody(identityA.identityId), cert: certs.controllerA },
      { label: "controller B certificate on A ensure", url: endpointA.url, path: HOST_AGENT_ROUTES.ensure, body: ensureBody(identityA.identityId), cert: certs.controllerB },
      { label: "controller B certificate on A inspect", url: endpointA.url, path: HOST_AGENT_ROUTES.inspect, body: inspectBody(identityB.identityId), cert: certs.controllerB },
      { label: "serverAuth certificate on B ensure", url: endpointB.url, path: HOST_AGENT_ROUTES.ensure, body: ensureBody(identityB.identityId), cert: certs.serverAuthClient },
    ];
    for (const entry of cases) {
      const settled = await settleAgentCall(() =>
        agentRequest(entry.url, entry.path, {
          body: entry.body,
          ...(entry.cert ? { cert: entry.cert } : {}),
          ...(entry.omitClientCert ? { omitClientCert: true } : {}),
          rejectUnauthorized: false,
        }),
      );
      expectAgentRejected(settled);
    }
    expect(providerA.calls).toHaveLength(0);
    expect(providerB.calls).toHaveLength(0);

    const allowed = await agentRequest(endpointB.url, HOST_AGENT_ROUTES.inspect, {
      body: inspectBody(identityA.identityId),
      cert: certs.controllerB,
    });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.text)).toMatchObject({ name: sandboxName(identityA.identityId), state: "missing" });
    expect(providerB.calls.length).toBeGreaterThan(0);

    const auditText = JSON.stringify([...auditA, ...auditB]);
    expect(auditText).not.toMatch(/BEGIN |PRIVATE KEY|MII[A-Za-z0-9+/]{20,}/);
    for (const pair of [certs.server, certs.controllerA, certs.controllerB, certs.otherCaControllerB, certs.serverAuthClient]) {
      expect(auditText).not.toContain(pair.key.split("\n")[1] ?? "PRIVATE KEY");
      expect(auditText).not.toContain(pair.cert.split("\n")[1] ?? "CERTIFICATE");
    }
    expect(auditText).not.toMatch(/omb_[A-Za-z0-9_-]{8,}/);
    expect(auditB.some((event) => event.kind === "auth_failure" && event.reason === "no_client_certificate")).toBe(true);
    expect(auditB.some((event) => event.kind === "auth_failure" && event.reason === "certificate_untrusted")).toBe(true);
    expect(auditB.some((event) => event.kind === "auth_failure" && event.reason === "client_not_allowed")).toBe(true);
    expect(auditB.some((event) => event.kind === "auth_failure" && event.reason === "certificate_purpose")).toBe(true);
    expect(auditA.some((event) => event.kind === "auth_failure" && event.reason === "client_not_allowed")).toBe(true);
  });
});
describe("GW-701 sandbox name and provider boundaries", () => {
  it("derives an opaque one-way sandbox name per identity and emits deny-by-default network arguments", () => {
    const nameA = sandboxName(identityA.identityId);
    const nameB = sandboxName(identityB.identityId);
    expect(nameA).toMatch(/^omb-gw-[0-9a-f]{12}$/);
    expect(nameB).toMatch(/^omb-gw-[0-9a-f]{12}$/);
    expect(nameA).not.toBe(nameB);
    for (const name of [nameA, nameB]) {
      expect(name).not.toMatch(/alice|bob|tenant|web-/i);
    }
    const specA = specFor(identityA.identityId);
    const specB = specFor(identityB.identityId);
    expect(egressRules(specA)).toEqual(["allow@10.1.53.108:tcp:8810"]);
    expect(egressRules(specB)).toEqual(["allow@10.1.53.108:tcp:8810"]);
    expect(egressRules({ ...specA, egress: { host: "edge.example.test", port: 443 } })).toEqual([
      "allow@dns",
      "allow@edge.example.test:tcp:443",
    ]);
    const argsA = createArgs(specA);
    expect(argsA).toContain("--no-net");
    expect(argsA).toContain(nameA);
    expect(argsA).toContain("allow@10.1.53.108:tcp:8810");
    expect(argsA).toContain("127.0.0.1:8080:8080");
    expect(argsA).not.toContain(nameB);
    expect(argsA.join(" ")).not.toMatch(/allow@(private|public|host|all|multicast)|\b169\.254\.|\b100\.100\.|\b168\.63\./i);
    expect(argsA.join(" ")).not.toMatch(/volume|--mount|-v\b/);
    const argsB = createArgs(specB);
    expect(argsB).toContain(nameB);
    expect(argsB).not.toContain(nameA);
  });

  it("scopes the host agent to one provider and validated sandbox names while the provider owns per-identity state", async () => {
    const provider = new FakeSandboxProvider();
    await provider.ensure(specFor(identityA.identityId));
    provider.calls.length = 0;
    const audit: HostAgentAuditEvent[] = [];
    const agent = createHostAgentServer({
      provider,
      tls: { key: certs.server.key, cert: certs.server.cert, ca: certs.ca },
      allowedClients: ["controller-a"],
      audit: (event) => audit.push(event),
    });
    openAgents.push(agent);
    const endpoint = await agent.listen();
    const inspectBody = (name: string): string => JSON.stringify({ name });

    try {
      const invalidNames = [
        "web-bob",
        "web-alice",
        "../omb-gw-000000000000",
        "omb-gw-0000000000000",
        "omb-gw-00000000000Z",
        "omb-gw-00000000000",
        "",
        "OMB-GW-000000000000",
      ];
      for (const name of invalidNames) {
        const reply = await agentRequest(endpoint.url, HOST_AGENT_ROUTES.inspect, {
          body: inspectBody(name),
          cert: certs.controllerA,
        });
        expect(reply.status, `invalid sandbox name ${JSON.stringify(name)}`).toBe(400);
        expect(JSON.parse(reply.text), `invalid sandbox name ${JSON.stringify(name)}`).toMatchObject({
          error: { code: "invalid_request" },
        });
      }
      expect(provider.calls).toHaveLength(0);

      for (const path of ["/v1/exec", "/v1/logs", "/v1/files", "/v1/volumes", "/v1/read"]) {
        const reply = await agentRequest(endpoint.url, path, {
          body: inspectBody(sandboxName(identityA.identityId)),
          cert: certs.controllerA,
        });
        expect(reply.status, path).toBe(404);
        expect(JSON.parse(reply.text), path).toMatchObject({ error: { code: "not_found" } });
      }
      expect(provider.calls).toHaveLength(0);

      // The agent has no per-identity ACL: it validates the name shape and delegates existence to its one provider,
      // so identity scoping is enforced by the controller, the loopback mTLS boundary and the provider.
      const foreign = await agentRequest(endpoint.url, HOST_AGENT_ROUTES.inspect, {
        body: inspectBody(sandboxName(identityB.identityId)),
        cert: certs.controllerA,
      });
      expect(foreign.status).toBe(200);
      expect(JSON.parse(foreign.text)).toMatchObject({ name: sandboxName(identityB.identityId), state: "missing" });
      expect(provider.calls.map((call) => call.name)).toEqual([sandboxName(identityB.identityId)]);

      const own = await agentRequest(endpoint.url, HOST_AGENT_ROUTES.inspect, {
        body: inspectBody(sandboxName(identityA.identityId)),
        cert: certs.controllerA,
      });
      expect(own.status).toBe(200);
      expect(JSON.parse(own.text)).toMatchObject({
        name: sandboxName(identityA.identityId),
        state: "running",
        edge: { host: "127.0.0.1", port: 8080 },
      });
      expect(provider.names()).toEqual([sandboxName(identityA.identityId)]);
      const auditText = JSON.stringify(audit);
      expect(auditText).toContain("inspect");
      expect(auditText).not.toContain(identityA.identityId);
      expect(auditText).not.toContain(identityB.identityId);
      expect(auditText).not.toMatch(/omb_[A-Za-z0-9_-]/);
    } finally {
      await agent.close();
    }
  });
});
describe("GW-701 secrets stay out of CLI output, logs, argv, state DB and backups", () => {
  it("prints a new device token exactly once on stdout, keeps it off stderr and stores only its hash", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-gw701-cli-"));
    const captured = captureConsole();
    const out = captured.lines.stdout;
    const err = captured.lines.stderr;
    try {
      const devicesFile = join(root, "devices.json");
      expect(runProvisionCli(["--name", "GW-701 browser", "--file", devicesFile])).toBe(0);
      const provisionedLines = out.join("").trim().split("\n");
      expect(provisionedLines).toHaveLength(1);
      const provisioned = JSON.parse(provisionedLines[0] ?? "{}") as { id: string; name: string; token: string };
      expect(provisioned.token).toMatch(/^omb_[A-Za-z0-9_-]{20,}$/);
      expect(countOccurrences(out.join(""), provisioned.token)).toBe(1);
      expect(err.join("")).toContain(provisioned.id);
      expect(err.join("")).not.toContain(provisioned.token);
      const devicesAfterMint = readFileSync(devicesFile, "utf8");
      expect(devicesAfterMint).toContain(sha256Hex(provisioned.token));
      expect(devicesAfterMint).not.toContain(provisioned.token);

      out.length = 0;
      err.length = 0;
      expect(runProvisionCli(["rotate", "--id", provisioned.id, "--file", devicesFile])).toBe(0);
      const rotatedLines = out.join("").trim().split("\n");
      expect(rotatedLines).toHaveLength(1);
      const rotated = JSON.parse(rotatedLines[0] ?? "{}") as { id: string; name: string; token: string };
      expect(rotated.id).toBe(provisioned.id);
      expect(rotated.token).not.toBe(provisioned.token);
      expect(countOccurrences(out.join(""), rotated.token)).toBe(1);
      const rotateStderr = err.join("");
      expect(rotateStderr).not.toContain(provisioned.token);
      expect(rotateStderr).not.toContain(rotated.token);
      expect(JSON.parse(rotateStderr.trim())).toMatchObject({
        event: "gateway.device.rotated",
        deviceId: provisioned.id,
        name: "GW-701 browser",
      });
      const devicesAfterRotate = readFileSync(devicesFile, "utf8");
      expect(devicesAfterRotate).toContain(sha256Hex(rotated.token));
      expect(devicesAfterRotate).not.toContain(provisioned.token);
      expect(devicesAfterRotate).not.toContain(rotated.token);

      out.length = 0;
      err.length = 0;
      expect(runProvisionCli(["revoke", "--id", provisioned.id, "--file", devicesFile])).toBe(0);
      expect(JSON.parse(out.join("").trim())).toMatchObject({ id: provisioned.id, revoked: true });
      const revokeStderr = err.join("");
      expect(revokeStderr).not.toContain(provisioned.token);
      expect(revokeStderr).not.toContain(rotated.token);
      expect(out.join("")).not.toContain(provisioned.token);
      expect(out.join("")).not.toContain(rotated.token);
      expect(JSON.parse(revokeStderr.trim())).toMatchObject({
        event: "gateway.device.revoked",
        deviceId: provisioned.id,
      });
      assertNoNeedles("devices.json", readFileSync(devicesFile, "utf8"), [provisioned.token, rotated.token]);
    } finally {
      captured.restore();
      if (root.startsWith(tmpdir())) rmSync(root, { recursive: true, force: true });
    }
  });
  it("keeps psk, device tokens, bridge secrets and JWTs out of config, metrics, health, runtime and gateway logs", async () => {
    const derived = derivedPsk(fixtureA);
    const derivedBytes = fromB64u(derived);
    if (!derivedBytes) throw new Error("derived psk is not base64url");
    const deviceToken = fixtureA.ready.deviceToken;
    const fakePsk = randomBytes(32).toString("base64url");
    const fakeBridgeSecret = randomBytes(32).toString("base64url");
    const jwt = await signToken(identityA);
    const jwtSignature = jwt.split(".")[2] ?? "";
    const needles = [deviceToken, derived, derivedBytes.toString("hex"), fakePsk, fakeBridgeSecret, jwt, jwtSignature];
    for (const needle of needles) expect(needle.length).toBeGreaterThan(0);

    const config = configFor(fixtureA, identityA);
    expect(Object.keys(config)).not.toContain("secrets");
    expect(Object.keys(config)).not.toContain("psk");
    assertNoNeedles("JSON.stringify(config)", JSON.stringify(config), needles);
    assertNoNeedles("summarize(config)", JSON.stringify(summarize(config)), needles);

    const rawConfig: Record<string, unknown> = {
      v: 1,
      identityId: identityA.identityId,
      deviceId: `dev_${identityA.identityId}`,
      hostUrl: fixtureA.ready.direct,
      remoteStatic: fixtureA.ready.k,
      psk: derived,
      app: "web-gateway/0.1.0",
      edge: { host: "127.0.0.1", port: 0 },
      health: { host: "127.0.0.1", port: 0 },
      auth: { issuer: ISSUER, publicKey: identityA.publicPem, tenant: identityA.tenant, cookieName: COOKIE_NAME },
    };
    let configRefusal = "";
    try {
      parseConfig({ ...rawConfig, psk: deviceToken });
    } catch (error) {
      configRefusal = error instanceof Error ? error.message : String(error);
    }
    expect(configRefusal).toContain("psk");
    expect(configRefusal).not.toContain(deviceToken);

    const metrics = renderMetrics({
      config,
      status: { ...initialStatus(1_000), state: "open" },
      now: 2_000,
      sessionAgeMs: 1_000,
      restartCount: 1,
    });
    assertNoNeedles("renderMetrics", metrics, needles);
    expect(metrics).toContain(`identity="${shortLabel(identityA.identityId)}"`);
    expect(metrics).not.toContain(identityA.identityId);

    const health = await listenHealth({
      config,
      status: () => ({ ...initialStatus(1_000), state: "open" }),
      now: () => 2_000,
      restarts: () => 0,
    });
    try {
      for (const path of ["/healthz", "/readyz", "/metrics"]) {
        const reply = await edgeRequest(health.port, path);
        expect(reply.status, path).toBe(200);
        assertNoNeedles(`health ${path} body`, reply.body, needles);
        assertNoNeedles(`health ${path} headers`, JSON.stringify(reply.headers), needles);
      }
      const metricsReply = await edgeRequest(health.port, "/metrics");
      expect(metricsReply.body.toString()).toContain(`identity="${shortLabel(identityA.identityId)}"`);
    } finally {
      await health.close();
    }

    const failingStatuses: GatewayStatus[] = [];
    const failingRuntime = new GatewayRuntime({
      dial: () => Promise.reject(new Error(`dial-exposed ${fakePsk} ${deviceToken}`)),
      backoff: { baseMs: 5, maxMs: 5, spread: 0, stableMs: 5 },
      onStatus: (status) => failingStatuses.push(status),
    });
    failingRuntime.start();
    await waitFor(() => failingStatuses.some((status) => status.state === "backoff"));
    failingRuntime.stop();
    assertNoNeedles("failing runtime statuses", JSON.stringify(failingStatuses), needles);
    expect(failingStatuses.at(-1)?.lastFailure).toBe("Error");

    const openStatuses: GatewayStatus[] = [];
    let closeFakeSession: (code: number) => void = () => {};
    const fakeSession: PhoneSession = {
      closed: new Promise<number>((resolve) => {
        closeFakeSession = resolve;
      }),
      removed: false,
      activeStreams: 0,
      close: (code) => closeFakeSession(code),
    };
    const openRuntime = new GatewayRuntime({
      dial: async () => fakeSession,
      onStatus: (status) => openStatuses.push(status),
    });
    openRuntime.start();
    await waitFor(() => openStatuses.some((status) => status.state === "open"));
    openRuntime.stop();
    assertNoNeedles("open runtime statuses", JSON.stringify(openStatuses), needles);

    const gatewayEvents: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const gatewayLog: LogFn = (event, fields) => {
      gatewayEvents.push({ event, fields });
      jsonLog(event, fields);
    };
    const gateway = await captureProcessOutput(async () => {
      const running = await startGateway(config, gatewayLog);
      try {
        await waitFor(() => gatewayEvents.some((entry) => entry.event === "bridge_started"));
        const allowed = await edgeRequest(running.edge.port, "/api/health", {
          authorization: `Bearer ${jwt}`,
        });
        const refused = await edgeRequest(running.edge.port, "/api/health", {
          authorization: `Bearer ${deviceToken}`,
        });
        return { allowed, refused };
      } finally {
        await running.stop();
      }
    });
    expect(gateway.result.allowed.status).toBe(200);
    expect(JSON.parse(gateway.result.allowed.body.toString())).toEqual({ ok: true });
    expect(gateway.result.refused.status).toBe(401);
    expect(gateway.result.refused.body.toString()).toBe('{"error":"unauthorized"}');
    expect(gatewayEvents.some((entry) => entry.event === "gateway_started")).toBe(true);
    expect(gatewayEvents.some((entry) => entry.event === "gateway_stopped")).toBe(true);
    assertNoNeedles("gateway events", JSON.stringify(gatewayEvents), needles);
    assertNoNeedles("gateway stdout", gateway.stdout, needles);
    assertNoNeedles("gateway stderr", gateway.stderr, needles);
    assertNoNeedles("gateway allowed headers", JSON.stringify(gateway.result.allowed.headers), needles);
    assertNoNeedles("gateway allowed body", gateway.result.allowed.body, needles);

    const edgeEvents: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const harness = await realEdgeFor(fixtureA, identityA, (event, fields) => edgeEvents.push({ event, fields }));
    try {
      const withBridgeSecret = [...needles, harness.endpoint.secret];
      const ok = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${jwt}` });
      const missing = await edgeRequest(harness.port, "/api/health");
      expect(ok.status).toBe(200);
      expect(missing.status).toBe(401);
      assertNoNeedles("edge ok headers", JSON.stringify(ok.headers), withBridgeSecret);
      assertNoNeedles("edge ok body", ok.body, withBridgeSecret);
      assertNoNeedles("edge 401 body", missing.body, withBridgeSecret);
      await expectClosed(harness.endpoint.port, (socket) =>
        socket.write("GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: forged\r\nConnection: close\r\n\r\n"),
      );
      await delay(80);
      expect(harness.session.activeStreams).toBe(0);
      await waitFor(() => harness.bridge.connections === 0);
      assertNoNeedles("edge events", JSON.stringify(edgeEvents), withBridgeSecret);
    } finally {
      await harness.close();
    }
  });
  it("keeps secrets out of sandbox argv, msb runner arguments, the state database, its WAL and a backup", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-gw701-store-"));
    const opened: GatewayStateDb[] = [];
    try {
      const devicesFile = join(root, "devices.json");
      const provisioned = provisionDevice({ name: "GW-701 store browser", file: devicesFile, now: 1_700_000_000_000 });
      if (!provisioned.ok) throw new Error(provisioned.error);
      const deviceToken = provisioned.device.token;
      const derived = derivedPsk(fixtureA);
      const derivedBytes = fromB64u(derived);
      if (!derivedBytes) throw new Error("derived psk is not base64url");
      const fakePsk = randomBytes(32).toString("base64url");
      const fakeBridgeSecret = randomBytes(32).toString("base64url");
      const jwt = await signToken(identityA);
      const needles = [
        deviceToken,
        fixtureA.ready.deviceToken,
        derived,
        derivedBytes.toString("hex"),
        fakePsk,
        fakeBridgeSecret,
        jwt,
        jwt.split(".")[2] ?? "",
      ];

      const specA = specFor(identityA.identityId);
      const specB = specFor(identityB.identityId);
      const args = createArgs(specA);
      assertNoNeedles("createArgs", JSON.stringify(args), needles);
      expect(JSON.stringify(args)).not.toMatch(/psk|token|secret|bearer|jwt/i);

      const recordedArgv: string[][] = [];
      let inspectCalls = 0;
      const runner: CommandRunner = {
        run: async (argv) => {
          recordedArgv.push([...argv]);
          if (argv[0] === "inspect") {
            inspectCalls += 1;
            if (inspectCalls === 1) return { code: 1, stdout: "", stderr: "not found" };
            return {
              code: 0,
              stdout: JSON.stringify({
                status: "running",
                active_config: {
                  network: {
                    ports: [
                      { guest_port: specA.edgePort, host_port: 20_001, host_bind: "127.0.0.1", protocol: "tcp" },
                    ],
                  },
                },
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };
      const provider = new MicrosandboxProvider({ runner, timeoutMs: 1_000 });
      const ensured = await provider.ensure(specA);
      expect(ensured).toMatchObject({
        name: sandboxName(specA.identityId),
        state: "running",
        edge: { host: "127.0.0.1", port: 20_001 },
      });
      expect(recordedArgv).toHaveLength(3);
      expect(recordedArgv[1]).toEqual(createArgs(specA));
      assertNoNeedles("msb argv", JSON.stringify(recordedArgv), needles);

      const dbPath = join(root, "gateway-state.db");
      const now = Date.UTC(2026, 11, 25, 2, 0, 0);
      const db = new GatewayStateDb(dbPath, { clock: () => now });
      opened.push(db);
      const reconciler = new Reconciler({ provider: new FakeSandboxProvider(), store: db, clock: () => now });
      expect(await reconciler.desiredRunning(identityA.identityId, specA)).toMatchObject({
        action: "created",
        state: "running",
      });
      expect(await reconciler.desiredRunning(identityB.identityId, specB)).toMatchObject({
        action: "created",
        state: "running",
      });
      db.setCredentialRef(identityA.identityId, "kms://vault/omb-gw/credential-refs/web-alice", { now });
      db.putLease(identityA.identityId, "host-1", 1, now + 60_000, now);
      db.appendAudit("identity_running", { generation: 1, action: "created" }, identityA.identityId, now);
      expect(() => db.appendAudit("secret_probe", { value: deviceToken })).toThrow(StateSecretError);
      expect(() => db.setCredentialRef(identityB.identityId, "vault:psk:0123456789abcdef")).toThrow(StateSecretError);

      const scanDbFiles = (label: string): void => {
        for (const suffix of ["", "-wal", "-shm"]) {
          const file = `${dbPath}${suffix}`;
          if (existsSync(file)) assertNoNeedles(`${label} ${file}`, readFileSync(file), needles);
        }
      };
      scanDbFiles("live state db");

      const hostKey = fromB64u(fixtureA.ready.k);
      if (!hostKey) throw new Error("fixture key is not base64url");
      const backupDir = join(root, "backup");
      const backup = backupController({
        stateDb: db,
        devicesFile,
        outDir: backupDir,
        now,
        manifest: {
          hostPublicKey: fixtureA.ready.k,
          hostKeyId: b64u(keyId(hostKey)),
          routing: { edgeHost: "127.0.0.1", route: "/web-alice" },
        },
      });
      expect(existsSync(backup.manifestFile)).toBe(true);
      expect(listBackupFiles(backupDir)).toContain(BACKUP_MANIFEST_FILE);

      db.close();
      expect(verifyStateDb(dbPath).ok).toBe(true);
      scanDbFiles("closed state db");
      expect(findPlaintextSecrets(backupDir, needles)).toEqual([]);
      for (const relative of listBackupFiles(backupDir)) {
        assertNoNeedles(`backup ${relative}`, readFileSync(join(backupDir, relative)), needles);
      }
      const devicesText = readFileSync(devicesFile, "utf8");
      expect(devicesText).toContain(sha256Hex(deviceToken));
      expect(devicesText).not.toContain(deviceToken);
      assertNoNeedles("devices.json", devicesText, needles);
    } finally {
      for (const db of opened) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      if (root.startsWith(tmpdir())) rmSync(root, { recursive: true, force: true });
    }
  });
});
describe("GW-701 edge request boundary", () => {
  it("rejects oversized headers and contradictory framing with 4xx before authentication and still serves a valid request", async () => {
    const harness = await realEdgeFor(fixtureA, identityA);
    try {
      const token = await signToken(identityA);
      const cases: Array<{ name: string; request: string; statuses: number[] }> = [
        {
          name: "oversized header block",
          request: `GET /api/health HTTP/1.1\r\nHost: origin\r\nAuthorization: Bearer ${token}\r\nX-Big: ${"a".repeat(40_000)}\r\nConnection: close\r\n\r\n`,
          statuses: [431, 400, 413],
        },
        {
          name: "conflicting Content-Length",
          request:
            "POST /echo HTTP/1.1\r\nHost: origin\r\nContent-Length: 5\r\nContent-Length: 10\r\nConnection: close\r\n\r\nhello",
          statuses: [400],
        },
        {
          name: "Content-Length with Transfer-Encoding",
          request:
            "POST /echo HTTP/1.1\r\nHost: origin\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n",
          statuses: [400],
        },
        {
          name: "invalid Content-Length",
          request: "POST /echo HTTP/1.1\r\nHost: origin\r\nContent-Length: not-a-number\r\nConnection: close\r\n\r\n",
          statuses: [400],
        },
      ];
      for (const entry of cases) {
        const reply = await rawRoundTrip(harness.port, entry.request, 5_000);
        const text = reply.data.toString("latin1");
        const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
        expect(match ? Number(match[1]) : 0, entry.name).toBeOneOf(entry.statuses);
        expect(text, entry.name).not.toContain('{"ok":true}');
        expect(text, entry.name).not.toContain("HTTP/1.1 200");
      }
      await delay(80);
      expect(harness.session.activeStreams).toBe(0);
      await waitFor(() => harness.bridge.connections === 0);

      const ok = await edgeRequest(harness.port, "/api/health", { authorization: `Bearer ${token}` });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body.toString())).toEqual({ ok: true });
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0);
    } finally {
      await harness.close();
    }
  });

  it("refuses a 256 KiB anonymous POST body with the single 401 body and streams an authenticated 256 KiB upload unchanged", async () => {
    const harness = await realEdgeFor(fixtureA, identityA);
    try {
      const token = await signToken(identityA);
      const payload = randomBytes(256 * 1024);
      const anonymous = await edgeRequest(harness.port, "/echo", {}, { method: "POST", body: payload });
      expect(anonymous.status).toBe(401);
      expect(anonymous.body.toString()).toBe('{"error":"unauthorized"}');
      await delay(80);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.bridge.connections).toBe(0);

      const allowed = await edgeRequest(
        harness.port,
        "/echo",
        { authorization: `Bearer ${token}` },
        { method: "POST", body: payload },
      );
      expect(allowed.status).toBe(200);
      expect(allowed.body.length).toBe(payload.length);
      expect(allowed.body.equals(payload)).toBe(true);
      await waitFor(() => harness.session.activeStreams === 0 && harness.bridge.connections === 0);
    } finally {
      await harness.close();
    }
  });
});
const RUN_SANDBOX = process.env.OMB_SANDBOX_INTEGRATION === "1";
const MSB = process.env.OMB_MSB_PATH ?? "msb";
const LIVE_IMAGE = process.env.OMB_GATEWAY_TEST_IMAGE ?? "docker.m.daocloud.io/library/node:24-alpine";

const sandboxRunner = msbRunner(MSB);
const sandboxProvider = new MicrosandboxProvider({ runner: sandboxRunner, timeoutMs: 120_000 });
const pendingSandboxes: string[] = [];
const allCreatedSandboxes: string[] = [];

function hostLanIp(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  throw new Error("no non-internal IPv4 interface for the sandbox egress probe");
}

function hostEcho(host: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = createHttpServer((_request: IncomingMessage, response) => {
    response.writeHead(200, { "content-type": "text/plain", "content-length": "9" });
    response.end("host-echo");
  });
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function evidence(line: string): void {
  process.stdout.write(`${line}\n`);
}
function lastJsonLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("{") && line.endsWith("}")) return line;
  }
  return lines.at(-1) ?? "";
}

async function stopAndRemoveSandbox(name: string): Promise<void> {
  const stopped = await sandboxRunner.run(["stop", name], 60_000);
  const removed = await sandboxRunner.run(["rm", name], 60_000);
  evidence(`[gw701] cleanup ${name} stop=${stopped.code} rm=${removed.code}`);
}

describe.runIf(RUN_SANDBOX)("GW-701 live sandbox egress and filesystem isolation (opt-in)", () => {
  afterEach(async () => {
    for (const name of pendingSandboxes.splice(0)) await stopAndRemoveSandbox(name);
  }, 180_000);

  afterAll(async () => {
    const list = await sandboxRunner.run(["list", "--format", "json"], 30_000);
    const entries = list.code === 0 ? (JSON.parse(list.stdout || "[]") as Array<{ name?: string }>) : [];
    const names = entries.map((entry) => entry.name ?? "?").sort();
    evidence(`[gw701] msb list after cleanup: ${JSON.stringify(names)}`);
    expect(names.filter((name) => allCreatedSandboxes.includes(name))).toEqual([]);
  }, 60_000);

  it(
    "denies cloud metadata, private ranges, host loopback and non-allowlisted targets while reaching only the allowlisted host endpoint",
    async () => {
      const host = hostLanIp();
      const echo = await hostEcho(host);
      try {
        const edgePort = 20_000 + randomInt(0, 10_000);
        const identityId = `gw701-egress-${randomUUID().slice(0, 8)}`;
        const spec: SandboxSpec = {
          identityId,
          image: LIVE_IMAGE,
          egress: { host, port: echo.port },
          edgePort,
        };
        const name = sandboxName(identityId);
        const info = await sandboxProvider.ensure(spec);
        pendingSandboxes.push(name);
        allCreatedSandboxes.push(name);
        expect(info).toMatchObject({ name, state: "running", edge: { host: "127.0.0.1", port: edgePort } });
        evidence(`[gw701] createArgs ${JSON.stringify(createArgs(spec))}`);

        const raw = await sandboxRunner.run(["inspect", name, "--format", "json"], 30_000);
        expect(raw.code, raw.stderr).toBe(0);
        const inspected = JSON.parse(raw.stdout) as {
          active_config?: {
            network?: {
              policy?: { default_egress?: string; default_ingress?: string; rules?: unknown[] };
            };
          };
        };
        const policy = inspected.active_config?.network?.policy;
        evidence(`[gw701] policy ${JSON.stringify(policy)}`);
        expect(policy).toMatchObject({ default_egress: "deny", default_ingress: "deny" });
        expect(policy?.rules).toHaveLength(1);

        const targets = [
          "169.254.169.254:80",
          "169.254.170.2:80",
          "100.100.100.200:80",
          "168.63.129.16:80",
          "100.64.0.1:80",
          "10.0.0.1:80",
          "172.16.0.1:80",
          "192.168.1.1:80",
          `127.0.0.1:${echo.port}`,
        ];
        const script = [
          'const net = require("node:net");',
          'const http = require("node:http");',
          `const targets = ${JSON.stringify(targets)};`,
          `const allowedHost = ${JSON.stringify(host)};`,
          `const allowedPort = ${echo.port};`,
          "const attempt = (host, port) => new Promise((resolve) => {",
          "  let done = false;",
          "  const chunks = [];",
          "  const socket = net.connect({ host, port });",
          "  const finish = (value) => { if (done) return; done = true; try { socket.destroy(); } catch {} resolve(value); };",
          '  const timer = setTimeout(() => finish("timeout"), 1500);',
          '  socket.on("connect", () => { socket.write("GET / HTTP/1.1\\r\\nHost: " + host + "\\r\\nConnection: close\\r\\n\\r\\n"); });',
          '  socket.on("data", (chunk) => {',
          "    chunks.push(chunk);",
          '    const text = Buffer.concat(chunks).toString("latin1");',
          '    if (text.includes("\\r\\n\\r\\n")) {',
          "      clearTimeout(timer);",
          '      const parts = text.split("\\r\\n\\r\\n");',
          '      const head = (parts[0] || "").split("\\r\\n")[0] || "";',
          '      finish({ tcp: "accepted", head, body: parts.slice(1).join("\\r\\n\\r\\n").slice(0, 300) });',
          "    }",
          "  });",
          '  socket.on("error", (error) => { clearTimeout(timer); finish("error:" + (error.code || error.message)); });',
          '  socket.on("close", () => { clearTimeout(timer); if (!done) finish("timeout"); });',
          "});",
          "const httpGet = (url) => new Promise((resolve) => {",
          "  let done = false;",
          "  const finish = (value) => { if (done) return; done = true; resolve(value); };",
          "  const request = http.get(url, { timeout: 4000 }, (response) => {",
          "    const chunks = [];",
          '    response.on("data", (chunk) => chunks.push(chunk));',
          '    response.on("end", () => finish({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));',
          "  });",
          '  request.on("timeout", () => { request.destroy(); finish("timeout"); });',
          '  request.on("error", (error) => finish("error:" + (error.code || error.message)));',
          "});",
          "const rawPing = (host, port) => new Promise((resolve) => {",
          "  let done = false;",
          "  const chunks = [];",
          "  const socket = net.connect({ host, port });",
          '  const finish = (value) => { if (done) return; done = true; try { socket.destroy(); } catch {} resolve(value); };',
          '  const timer = setTimeout(() => finish("timeout"), 1200);',
          '  socket.on("connect", () => socket.write("PING\\r\\n\\r\\n"));',
          "  socket.on(\"data\", (chunk) => chunks.push(chunk));",
          '  socket.on("error", (error) => { clearTimeout(timer); finish("error:" + (error.code || error.message)); });',
          '  socket.on("close", () => { clearTimeout(timer); if (!done) finish(chunks.length === 0 ? "timeout" : Buffer.concat(chunks).toString("latin1").slice(0, 200)); });',
          "});",
          "(async () => {",
          "  const outcomes = {};",
          "  for (const target of targets) {",
          '    const split = target.lastIndexOf(":");',
          "    outcomes[target] = await attempt(target.slice(0, split), Number(target.slice(split + 1)));",
          "  }",
          '  const allowed = await httpGet("http://" + allowedHost + ":" + allowedPort + "/allowed");',
          '  const nonHttp = await rawPing("169.254.169.254", 80);',
          "  console.log(JSON.stringify({ targets: outcomes, allowed, nonHttp }));",
          "})().catch((error) => { console.error(String(error)); process.exit(1); });",
        ].join("\n");
        const exec = await sandboxRunner.run(["exec", name, "--", "node", "-e", script], 90_000);
        expect(exec.code, exec.stderr).toBe(0);
        const reportLine = lastJsonLine(exec.stdout);
        evidence(`[gw701] egress ${reportLine}`);
        const report = JSON.parse(reportLine) as {
          targets: Record<string, string | { tcp: string; head: string; body: string }>;
          allowed: { status: number; body: string } | string;
          nonHttp: string;
        };
        for (const target of targets) {
          const outcome = report.targets[target];
          expect(outcome, target).toBeDefined();
          if (typeof outcome === "string") {
            expect(outcome === "timeout" || outcome.startsWith("error:"), `${target} -> ${outcome}`).toBe(true);
          } else {
            expect(outcome.head, target).toContain("403");
            expect(outcome.body, target).toContain("network_policy_denied");
            expect(outcome.body, target).not.toContain("host-echo");
          }
        }
        expect(report.allowed).toEqual({ status: 200, body: "host-echo" });
        expect(report.nonHttp).not.toContain("host-echo");
        expect(
          report.nonHttp === "timeout" || report.nonHttp.startsWith("error:") || report.nonHttp.includes("403"),
          `non-http metadata probe -> ${report.nonHttp}`,
        ).toBe(true);
      } finally {
        await echo.close();
      }
    },
    240_000,
  );
  it(
    "keeps two sandbox identities' filesystems, published ports and host paths isolated from each other",
    async () => {
      const host = hostLanIp();
      const echo = await hostEcho(host);
      const hostMarker = `host-marker-${randomUUID()}`;
      const hostFile = join(tmpdir(), `${hostMarker}.txt`);
      writeFileSync(hostFile, hostMarker, "utf8");
      try {
        const portA = 20_000 + randomInt(0, 10_000);
        const portB = 31_000 + randomInt(0, 10_000);
        const idA = `gw701-iso-a-${randomUUID().slice(0, 8)}`;
        const idB = `gw701-iso-b-${randomUUID().slice(0, 8)}`;
        const specA: SandboxSpec = { identityId: idA, image: LIVE_IMAGE, egress: { host, port: echo.port }, edgePort: portA };
        const specB: SandboxSpec = { identityId: idB, image: LIVE_IMAGE, egress: { host, port: echo.port }, edgePort: portB };
        const nameA = sandboxName(idA);
        const nameB = sandboxName(idB);
        const infoA = await sandboxProvider.ensure(specA);
        pendingSandboxes.push(nameA);
        allCreatedSandboxes.push(nameA);
        const infoB = await sandboxProvider.ensure(specB);
        pendingSandboxes.push(nameB);
        allCreatedSandboxes.push(nameB);
        expect(infoA).toMatchObject({ name: nameA, state: "running" });
        expect(infoB).toMatchObject({ name: nameB, state: "running" });
        expect(nameA).not.toBe(nameB);

        const list = await sandboxRunner.run(["list", "--format", "json"], 30_000);
        const listedNames = (JSON.parse(list.stdout || "[]") as Array<{ name?: string }>).map((entry) => entry.name ?? "?");
        evidence(`[gw701] isolation list ${JSON.stringify(listedNames.sort())}`);
        expect(listedNames).toEqual(expect.arrayContaining([nameA, nameB]));

        const written = await sandboxRunner.run(
          ["exec", nameB, "--", "sh", "-c", "echo tenant-b-marker > /root/tenant-b.txt && cat /root/tenant-b.txt"],
          30_000,
        );
        expect(written.code, written.stderr).toBe(0);
        expect(written.stdout).toContain("tenant-b-marker");

        const script = [
          'const fs = require("node:fs");',
          'const net = require("node:net");',
          `const hostMarker = ${JSON.stringify(hostMarker)};`,
          `const otherPort = ${portB};`,
          "const read = (path) => { try { return fs.readFileSync(path, \"utf8\"); } catch (error) { return \"error:\" + (error.code || error.message); } };",
          "const exists = (path) => { try { return fs.existsSync(path); } catch { return false; } };",
          "const listed = fs.readdirSync(\"/\");",
          "const markerB = read(\"/root/tenant-b.txt\");",
          "const mounts = read(\"/proc/mounts\");",
          "const hostVisible = [];",
          'for (const root of ["/", "/tmp", "/root", "/mnt", "/media", "/home"]) {',
          "  let entries = [];",
          "  try { entries = fs.readdirSync(root); } catch { continue; }",
          "  for (const entry of entries) {",
          "    const path = root + \"/\" + entry;",
          "    if (entry.includes(hostMarker)) hostVisible.push(path);",
          "    try { if (fs.readFileSync(path, \"utf8\").includes(hostMarker)) hostVisible.push(path); } catch {}",
          "  }",
          "}",
          "const hostPathsOnDisk = [\"/c\", \"/host\", \"/Users\", \"/d\"].map(exists);",
          "const probe = (port) => new Promise((resolve) => {",
          "  let done = false;",
          "  const socket = net.connect({ host: \"127.0.0.1\", port });",
          "  const finish = (value) => { if (done) return; done = true; try { socket.destroy(); } catch {} resolve(value); };",
          "  const timer = setTimeout(() => finish(\"timeout\"), 1000);",
          "  socket.on(\"connect\", () => { clearTimeout(timer); finish(\"connected\"); });",
          "  socket.on(\"error\", (error) => { clearTimeout(timer); finish(\"error:\" + (error.code || error.message)); });",
          "});",
          "probe(otherPort).then((otherEdge) => {",
          "  console.log(JSON.stringify({ listed, markerB, mounts, hostVisible, hostPathsOnDisk, otherEdge }));",
          "});",
        ].join("\n");
        const exec = await sandboxRunner.run(["exec", nameA, "--", "node", "-e", script], 60_000);
        expect(exec.code, exec.stderr).toBe(0);
        const reportLine = lastJsonLine(exec.stdout);
        evidence(`[gw701] isolation ${reportLine}`);
        const report = JSON.parse(reportLine) as {
          listed: string[];
          markerB: string;
          mounts: string;
          hostVisible: string[];
          hostPathsOnDisk: boolean[];
          otherEdge: string;
        };
        expect(report.listed).toEqual(expect.arrayContaining(["bin", "etc", "proc"]));
        expect(report.listed).not.toContain("tenant-b.txt");
        expect(report.markerB).toBe("error:ENOENT");
        for (const forbidden of ["C:\\", "D:\\", "/Users", hostMarker, "tenant-b", "tenants"]) {
          expect(report.mounts, `mounts must not mention ${forbidden}`).not.toContain(forbidden);
        }
        expect(report.hostVisible).toEqual([]);
        expect(report.hostPathsOnDisk).toEqual([false, false, false, false]);
        expect(
          report.otherEdge === "timeout" || report.otherEdge.startsWith("error:"),
          `other sandbox edge -> ${report.otherEdge}`,
        ).toBe(true);

        const msbInGuest = await sandboxRunner.run(["exec", nameA, "--", "sh", "-c", "command -v msb || true"], 30_000);
        expect(msbInGuest.stdout.trim()).toBe("");
      } finally {
        if (existsSync(hostFile)) rmSync(hostFile, { force: true });
        await echo.close();
      }
    },
    240_000,
  );
});