// The loopback bridge against a real E2E session: raw HTTP, WebSocket, SSE, backpressure, cancellation and the
// session lifecycle through a 127.0.0.1 listener. No KVM and no real data directory.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { credentialHash, fromB64u, keyId, psk } from "../../src/e2e/credentials.ts";
import { TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { dial } from "../../src/e2e/phone.ts";
import type { E2ESession } from "../../src/e2e/session.ts";
import {
  HEAD_TIMEOUT_MS,
  LoopbackOriginBridge,
  MAX_HEAD_BYTES,
  type BridgeEndpoint,
  type BridgeOptions,
  type BridgeSession,
} from "../../src/gateway/bridge.ts";
import { GatewayRuntime, type PhoneSession } from "../../src/gateway/runtime.ts";

const SERVER = fileURLToPath(new URL("../../src/e2e/interop-server.ts", import.meta.url));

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

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await delay(20);
  }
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

interface Harness {
  session: E2ESession<never>;
  bridge: LoopbackOriginBridge;
  endpoint: BridgeEndpoint;
  close(): Promise<void>;
}

async function bridgeFor(ready: Ready = shared.ready, options: BridgeOptions = {}): Promise<Harness> {
  const session = await dialTo(ready);
  const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 150, ...options });
  const endpoint = await bridge.start(session as unknown as BridgeSession);
  return {
    session,
    bridge,
    endpoint,
    close: async () => {
      session.shutdown();
      await bridge.close();
    },
  };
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

interface Chunk {
  at: number;
  data: Buffer;
}

function roundTrip(port: number, request: string, ms = 10_000): Promise<{ data: Buffer; chunks: Chunk[] }> {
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

function collect(socket: Socket, ms = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("response timed out"));
    }, ms);
    socket.once("error", reject);
    socket.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("latin1"));
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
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

interface HttpReply {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

function httpVia(
  port: number,
  secret: string | null,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const allHeaders: Record<string, string> = { ...headers };
    if (secret !== null) allHeaders["X-OMB-Loopback"] = secret;
    if (body) allHeaders["Content-Length"] = String(body.length);
    const req = httpRequest(
      { method, path, host: "origin", headers: allHeaders, createConnection: () => connect({ host: "127.0.0.1", port }) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const pattern = (start: number, length: number): Buffer => {
  const out = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) out[index] = (start + index) % 251;
  return out;
};

const healthRequest = (secret: string | null): string =>
  "GET /api/health HTTP/1.1\r\nHost: origin\r\n" +
  (secret === null ? "" : `X-OMB-Loopback: ${secret}\r\n`) +
  "Connection: close\r\n\r\n";

describe("loopback bridge", () => {
  it("forwards HTTP requests after a valid loopback header and keeps bytes that arrived with the head", async () => {
    const harness = await bridgeFor();
    try {
      const reply = await httpVia(harness.endpoint.port, harness.endpoint.secret, "GET", "/api/health");
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body.toString())).toEqual({ ok: true });

      const socket = await connectLocal(harness.endpoint.port);
      const response = collect(socket);
      const secret = harness.endpoint.secret;
      socket.write(`GET /api/health HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret.slice(0, 20)}`);
      await delay(20);
      socket.write(`${secret.slice(20)}\r\nConnection: close\r\n\r\n`);
      const split = await response;
      expect(split.startsWith("HTTP/1.1 200")).toBe(true);
      expect(split).toContain('{"ok":true}');

      const echo = await roundTrip(
        harness.endpoint.port,
        `POST /echo HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret}\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello world`,
      );
      const text = echo.data.toString("latin1");
      expect(text.startsWith("HTTP/1.1 200")).toBe(true);
      expect(text).toContain("hello world");
      await waitFor(() => harness.session.activeStreams === 0);
    } finally {
      await harness.close();
    }
  });

  it("closes connections without opening a stream when the loopback header is missing, wrong, too long, or late", async () => {
    expect(HEAD_TIMEOUT_MS).toBe(2_000);
    expect(MAX_HEAD_BYTES).toBe(16 * 1024);
    const harness = await bridgeFor(shared.ready, { headerTimeoutMs: 120 });
    try {
      const { port, secret } = harness.endpoint;
      const wrong = (secret[0] === "A" ? "B" : "A") + secret.slice(1);

      await expectClosed(port, (socket) => socket.write(healthRequest(null)));
      await expectClosed(port, (socket) => socket.write(healthRequest(wrong)));
      await expectClosed(port, (socket) =>
        socket.write(`GET /api/health HTTP/1.1\r\nHost: origin\r\nX-Pad: ${"a".repeat(17 * 1024)}\r\n\r\n`),
      );
      await expectClosed(port, (socket) => socket.write("GET /api/health HTTP/1.1\r\nHost: origin\r\n"));
      await waitFor(() => harness.bridge.connections === 0);
      expect(harness.session.activeStreams).toBe(0);
      expect(harness.session.state).toBe("open");
    } finally {
      await harness.close();
    }
  });

  it("carries a WebSocket upgrade and echoes frames through the tunnel", async () => {
    const harness = await bridgeFor();
    try {
      const socket = await connectLocal(harness.endpoint.port);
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
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nX-OMB-Loopback: ${harness.endpoint.secret}\r\n\r\n`,
      );
      await upgraded;
      expect(Buffer.concat(received).toString("latin1")).toContain("101 Switching Protocols");

      const mask = randomBytes(4);
      const text = Buffer.from("hello viewer");
      const masked = Buffer.from(text.map((byte, index) => byte ^ mask[index % 4]));
      socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | text.length]), mask, masked]));

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("echo timed out")), 10_000);
        const check = () => {
          if (Buffer.concat(received).toString("latin1").includes("hello viewer")) {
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

  it("delivers a streamed SSE response in pieces", async () => {
    const harness = await bridgeFor();
    try {
      const request =
        "GET /sse?events=3&size=6&gapMs=70 HTTP/1.1\r\nHost: origin\r\n" +
        `X-OMB-Loopback: ${harness.endpoint.secret}\r\nConnection: close\r\n\r\n`;
      const { data, chunks } = await roundTrip(harness.endpoint.port, request);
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

  it("passes a large response to a slow reader without loss and without unbounded buffering", async () => {
    const session = await dialTo(shared.ready);
    const observed: { stream: Duplex | null } = { stream: null };
    const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 150 });
    const endpoint = await bridge.start({
      closed: session.closed,
      openStream: () => {
        const stream = session.openStream();
        observed.stream = stream;
        return stream;
      },
    });
    try {
      const total = 8 * 1024 * 1024;
      const socket = await connectLocal(endpoint.port);
      socket.write(
        `GET /bytes?n=${total} HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${endpoint.secret}\r\nConnection: close\r\n\r\n`,
      );
      socket.pause();
      await delay(400);
      const stream = observed.stream;
      expect(stream).not.toBeNull();
      expect(session.activeStreams).toBe(1);
      // The yamux stream window bounds what the MuxStream can buffer while the local reader is stalled.
      expect(stream!.readableLength).toBeLessThanOrEqual(3 * 1024 * 1024);
      expect(stream!.readableLength).toBeLessThan(total / 2);

      const hash = createHash("sha256");
      let header = Buffer.alloc(0);
      let bodyBytes = 0;
      let bodyStarted = false;
      const finished = new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("end", resolve);
        socket.on("data", (chunk: Buffer) => {
          socket.pause();
          if (!bodyStarted) {
            header = Buffer.concat([header, chunk]);
            const split = header.indexOf("\r\n\r\n");
            if (split >= 0) {
              const body = header.subarray(split + 4);
              header = Buffer.alloc(0);
              bodyStarted = true;
              if (body.length > 0) {
                bodyBytes += body.length;
                hash.update(body);
              }
            }
          } else {
            bodyBytes += chunk.length;
            hash.update(chunk);
          }
          setTimeout(() => {
            if (!socket.destroyed) socket.resume();
          }, 1);
        });
      });
      socket.resume();
      await finished;
      expect(bodyBytes).toBe(total);
      expect(hash.digest("hex")).toBe(createHash("sha256").update(pattern(0, total)).digest("hex"));
      await waitFor(() => session.activeStreams === 0);
    } finally {
      await bridge.close();
      session.shutdown();
    }
  }, 30_000);

  it("cleans up the stream when the local client cancels mid-response", async () => {
    const harness = await bridgeFor();
    try {
      const socket = await connectLocal(harness.endpoint.port);
      const first = firstChunk(socket);
      socket.write(`GET /hang HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${harness.endpoint.secret}\r\n\r\n`);
      await first;
      await waitFor(() => harness.session.activeStreams === 1);
      socket.resetAndDestroy();
      await waitFor(() => harness.session.activeStreams === 0);

      const reply = await roundTrip(harness.endpoint.port, healthRequest(harness.endpoint.secret));
      expect(reply.data.toString("latin1")).toContain('{"ok":true}');
    } finally {
      await harness.close();
    }
  });

  it("closes every local connection and frees the port when the session ends", async () => {
    const harness = await bridgeFor();
    const { port, secret } = harness.endpoint;
    let closed = false;
    try {
      const socket = await connectLocal(port);
      socket.once("close", () => {
        closed = true;
      });
      const first = firstChunk(socket);
      socket.write(`GET /hang HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${secret}\r\n\r\n`);
      await first;

      harness.session.shutdown();
      await waitFor(() => closed);
      await harness.bridge.close();
      expect(harness.bridge.connections).toBe(0);
      await expect(connectLocal(port)).rejects.toThrow();

      const rebound = await new Promise<number>((resolve, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => {
          const address = probe.address();
          const bound = typeof address === "object" && address !== null ? address.port : 0;
          probe.close(() => resolve(bound));
        });
      });
      expect(rebound).toBe(port);
    } finally {
      await harness.close();
    }
  });

  it("gives each reconnected session its own secret and releases the old bridge", async () => {
    const first = await launchFixture();
    const port = new URL(first.url).port;
    const bridges: LoopbackOriginBridge[] = [];
    const sessions: PhoneSession[] = [];
    const runtime = new GatewayRuntime({
      dial: async () => {
        const session = await dialTo(first.ready);
        sessions.push(session);
        return session;
      },
      random: () => 0.5,
      backoff: { baseMs: 100, maxMs: 400, stableMs: 10_000 },
      attach: (session) => {
        const bridge = new LoopbackOriginBridge({ headerTimeoutMs: 150 });
        bridges.push(bridge);
        bridge.start(session as unknown as BridgeSession).then(undefined, () => {});
        return bridge;
      },
    });

    try {
      runtime.start();
      await waitFor(() => runtime.status().state === "open" && bridges.length === 1 && bridges[0].endpoint !== null);
      const firstBridge = bridges[0];
      const firstEndpoint = firstBridge.endpoint as BridgeEndpoint;
      const health = await roundTrip(firstEndpoint.port, healthRequest(firstEndpoint.secret));
      expect(health.data.toString("latin1")).toContain('{"ok":true}');

      const hanging = await connectLocal(firstEndpoint.port);
      let hangingClosed = false;
      hanging.once("close", () => {
        hangingClosed = true;
      });
      hanging.write(`GET /hang HTTP/1.1\r\nHost: origin\r\nX-OMB-Loopback: ${firstEndpoint.secret}\r\n\r\n`);
      await firstChunk(hanging);

      const firstExit = new Promise<void>((resolve) => first.child.once("exit", () => resolve()));
      first.child.kill("SIGTERM");
      await waitFor(() => runtime.status().state === "backoff");
      await waitFor(() => hangingClosed && firstBridge.connections === 0);
      await firstBridge.close();
      await expect(connectLocal(firstEndpoint.port)).rejects.toThrow();
      await firstExit;

      await launchFixture(port);
      await waitFor(
        () => runtime.status().state === "open" && bridges.length === 2 && bridges[1].endpoint !== null,
        20_000,
      );
      const secondBridge = bridges[1];
      const secondEndpoint = secondBridge.endpoint as BridgeEndpoint;
      expect(secondEndpoint.secret).not.toBe(firstEndpoint.secret);
      expect(secondEndpoint.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

      await expectClosed(secondEndpoint.port, (socket) => socket.write(healthRequest(firstEndpoint.secret)));
      await delay(50);
      expect(sessions[1].activeStreams).toBe(0);

      const through = await roundTrip(secondEndpoint.port, healthRequest(secondEndpoint.secret));
      expect(through.data.toString("latin1")).toContain('{"ok":true}');

      runtime.stop();
      await waitFor(() => secondBridge.connections === 0);
      await secondBridge.close();
      await expect(connectLocal(secondEndpoint.port)).rejects.toThrow();
    } finally {
      runtime.stop();
      for (const bridge of bridges) await bridge.close();
    }
  }, 60_000);
});
