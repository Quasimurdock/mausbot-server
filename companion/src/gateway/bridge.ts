// The browser-facing half of one E2E session: a loopback TCP listener that hands each local connection to the
// session as one raw stream, after checking the per-session loopback header. HTTP/1.1 is never parsed here.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

export const LOOPBACK_HEADER = "x-omb-loopback";
export const MAX_HEAD_BYTES = 16 * 1024;
export const HEAD_TIMEOUT_MS = 2_000;

const SECRET_BYTES = 32;
const HEAD_END = Buffer.from("\r\n\r\n");

/** The part of `E2ESession` the bridge uses. */
export interface BridgeSession {
  openStream(): Duplex;
  readonly closed: Promise<number>;
}

export interface BridgeEndpoint {
  readonly port: number;
  readonly secret: string;
}

export interface BridgeOptions {
  /** The first request head must be complete this long after the local connection is accepted. */
  readonly headerTimeoutMs?: number;
  /** The first request head, terminator included, may not be longer than this. */
  readonly maxHeadBytes?: number;
}

interface Connection {
  readonly socket: Socket;
  stream: Duplex | null;
}

export class LoopbackOriginBridge {
  readonly #headerTimeoutMs: number;
  readonly #maxHeadBytes: number;
  readonly #connections = new Set<Connection>();
  #server: Server | null = null;
  #secret: Buffer | null = null;
  #endpoint: BridgeEndpoint | null = null;
  #rejectStart: ((error: Error) => void) | null = null;
  #closing: Promise<void> | null = null;
  #closed = false;

  constructor(options: BridgeOptions = {}) {
    this.#headerTimeoutMs = options.headerTimeoutMs ?? HEAD_TIMEOUT_MS;
    this.#maxHeadBytes = options.maxHeadBytes ?? MAX_HEAD_BYTES;
  }

  /** The bound port and its secret, once `start()` resolved. The secret is never logged. */
  get endpoint(): BridgeEndpoint | null {
    return this.#endpoint;
  }

  get connections(): number {
    return this.#connections.size;
  }

  /** Listens on 127.0.0.1:0 for the lifetime of `session`. */
  start(session: BridgeSession): Promise<BridgeEndpoint> {
    if (this.#closed || this.#server) return Promise.reject(new Error("loopback bridge cannot be started again"));
    const secretText = randomBytes(SECRET_BYTES).toString("base64url");
    this.#secret = Buffer.from(secretText, "latin1");
    const server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket, session));
    this.#server = server;

    const started = new Promise<BridgeEndpoint>((resolve, reject) => {
      const fail = (error: Error) => {
        server.removeListener("listening", listening);
        this.#rejectStart = null;
        if (this.#server === server) this.#server = null;
        reject(error);
      };
      const listening = () => {
        server.removeListener("error", fail);
        this.#rejectStart = null;
        if (this.#closed) return;
        server.on("error", () => {});
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("loopback bridge has no TCP address"));
          return;
        }
        this.#endpoint = { port: address.port, secret: secretText };
        resolve(this.#endpoint);
      };
      this.#rejectStart = reject;
      server.once("error", fail);
      server.once("listening", listening);
      server.listen(0, "127.0.0.1");
    });
    void session.closed.then(() => this.close());
    return started;
  }

  /** Stops listening and drops every local connection and stream this bridge opened. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const rejectStart = this.#rejectStart;
    this.#rejectStart = null;
    rejectStart?.(new Error("loopback bridge closed"));
    for (const connection of this.#connections) {
      connection.stream?.destroy();
      connection.socket.destroy();
    }
    this.#connections.clear();
    const server = this.#server;
    this.#server = null;
    this.#closing = (async () => {
      if (!server) return;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    })();
    return this.#closing;
  }

  #accept(socket: Socket, session: BridgeSession): void {
    if (this.#closed) {
      socket.destroy();
      return;
    }
    socket.pause();
    socket.setNoDelay(true);
    const connection: Connection = { socket, stream: null };
    this.#connections.add(connection);
    socket.on("error", () => {});

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stream: Duplex | null = null;
    const chunks: Buffer[] = [];
    let buffered = 0;

    const clearTimer = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    };

    const abandon = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      socket.removeListener("readable", onReadable);
      socket.removeListener("end", onEnd);
      socket.destroy();
    };

    const onEnd = () => abandon();

    const onSocketClose = () => {
      this.#connections.delete(connection);
      if (!settled) {
        settled = true;
        clearTimer();
        socket.removeListener("readable", onReadable);
        socket.removeListener("end", onEnd);
        return;
      }
      if (stream && !stream.destroyed && !(socket.readableEnded && socket.writableFinished)) stream.destroy();
    };

    const acceptHead = (prefix: Buffer) => {
      settled = true;
      clearTimer();
      socket.removeListener("readable", onReadable);
      socket.removeListener("end", onEnd);
      let opened: Duplex;
      try {
        opened = session.openStream();
      } catch {
        socket.destroy();
        return;
      }
      stream = opened;
      connection.stream = opened;
      opened.on("error", () => socket.destroy());
      opened.on("close", () => {
        if (!socket.destroyed && !opened.readableEnded) socket.destroy();
      });
      opened.pipe(socket, { end: true });
      if (opened.write(prefix)) {
        socket.pipe(opened, { end: true });
      } else {
        opened.once("drain", () => {
          if (!socket.destroyed && !opened.destroyed) socket.pipe(opened, { end: true });
        });
      }
    };

    const onReadable = () => {
      for (;;) {
        const chunk = socket.read() as Buffer | null;
        if (chunk === null) break;
        if (chunk.length === 0) continue;
        chunks.push(chunk);
        buffered += chunk.length;
        const combined = Buffer.concat(chunks, buffered);
        const end = combined.indexOf(HEAD_END);
        if (end >= 0) {
          const headEnd = end + HEAD_END.length;
          if (headEnd > this.#maxHeadBytes || !this.#authorized(combined.subarray(0, headEnd))) {
            abandon();
            return;
          }
          acceptHead(combined);
          return;
        }
        if (buffered >= this.#maxHeadBytes) {
          abandon();
          return;
        }
      }
    };

    socket.on("readable", onReadable);
    socket.once("end", onEnd);
    socket.once("close", onSocketClose);
    timer = setTimeout(abandon, this.#headerTimeoutMs);
  }

  #authorized(head: Buffer): boolean {
    const secret = this.#secret;
    if (!secret) return false;
    let found = 0;
    let matched = false;
    const lines = head.toString("latin1").split("\r\n");
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.length === 0) break;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      if (line.slice(0, colon).toLowerCase() !== LOOPBACK_HEADER) continue;
      found += 1;
      if (found > 1) return false;
      const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
      const candidate = Buffer.from(value, "latin1");
      matched = candidate.length === secret.length && timingSafeEqual(candidate, secret);
    }
    return found === 1 && matched;
  }
}
