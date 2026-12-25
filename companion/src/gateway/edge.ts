// The browser-facing edge of one web identity: authenticates every HTTP request and WebSocket upgrade with the
// control plane's JWT, then proxies it to the current open session's loopback bridge. The loopback secret stays on
// the 127.0.0.1 hop and the edge is the only writer of the loopback header; client values are always discarded.
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  createBrowserAuthenticator,
  toAuthFailureResponse,
  type BrowserAuthFailure,
  type BrowserAuthenticator,
} from "./browser-auth.ts";
import { LOOPBACK_HEADER, type BridgeEndpoint } from "./bridge.ts";
import { DEFAULT_COOKIE_NAME, type GatewayConfig } from "./config.ts";
import { badGatewayPage, gatewayTimeoutPage, reconnectPage, unavailablePage, type EdgePage } from "./edge-page.ts";
import type { GatewayStatus } from "./status.ts";

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;

export type EdgeLog = (event: string, fields?: Record<string, unknown>) => void;

export interface EdgeDeps {
  readonly config: GatewayConfig;
  readonly status: () => GatewayStatus;
  /** The loopback bridge of the current open session, or null while there is none. */
  readonly endpoint: () => BridgeEndpoint | null;
  readonly log?: EdgeLog;
  /** Connect and response-header deadline for one proxied request, in milliseconds. */
  readonly upstreamTimeoutMs?: number;
}

export interface ListeningEdgeServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

const LOOPBACK_NAME = "X-OMB-Loopback";

// RFC 7230 §6.1 hop-by-hop headers. `upgrade` is restored only for WebSocket handshakes; `connection` is re-set
// by the edge on every upstream request.
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

// Forwarding metadata the edge owns. A client value is discarded rather than appended to, so a browser cannot
// choose its own forwarded address, host or scheme. The edge sets X-Forwarded-For from the socket address,
// X-Forwarded-Host from the client's Host and X-Forwarded-Proto from the edge listener itself.
const EDGE_OWNED: ReadonlySet<string> = new Set([
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-real-ip",
]);

// Identity headers are ignored by the authenticator and never forwarded: the verified JWT is the only identity
// statement the gateway makes to the origin.
const IDENTITY_HEADERS: ReadonlySet<string> = new Set([
  "x-auth-request-access-token",
  "x-auth-request-email",
  "x-auth-request-groups",
  "x-auth-request-user",
  "x-forwarded-user",
  "x-user",
]);

const STATUS_TEXT: Readonly<Record<number, string>> = {
  401: "Unauthorized",
  403: "Forbidden",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

function buildAuthenticator(config: GatewayConfig, log: EdgeLog | undefined): BrowserAuthenticator | null {
  const auth = config.auth;
  if (!auth) {
    log?.("edge_auth_not_configured", { effect: "requests_refused" });
    return null;
  }
  try {
    return createBrowserAuthenticator({
      issuer: auth.issuer,
      identityId: config.identityId,
      publicKey: auth.publicKey,
      algorithms: auth.algorithms,
      clockTolerance: auth.clockTolerance,
      maxTokenAge: auth.maxTokenAge,
      tenant: auth.tenant,
      cookieName: auth.cookieName,
    });
  } catch {
    log?.("edge_auth_invalid", { effect: "requests_refused" });
    return null;
  }
}

function headerValue(rawHeaders: readonly string[], name: string): string | null {
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) return rawHeaders[index + 1] ?? null;
  }
  return null;
}

function connectionTokens(rawHeaders: readonly string[]): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() !== "connection") continue;
    for (const token of (rawHeaders[index + 1] ?? "").split(",")) {
      const name = token.trim().toLowerCase();
      if (name.length > 0) tokens.add(name);
    }
  }
  return tokens;
}

function stripCookie(cookieHeader: string, cookieName: string): string {
  const kept: string[] = [];
  for (const pair of cookieHeader.split(";")) {
    const trimmed = pair.trim();
    if (trimmed.length === 0) continue;
    const equals = trimmed.indexOf("=");
    const name = equals === -1 ? trimmed : trimmed.slice(0, equals).trim();
    if (name === cookieName) continue;
    kept.push(trimmed);
  }
  return kept.join("; ");
}

/**
 * The client headers, minus the loopback header, hop-by-hop headers (and any header nominated by `Connection`),
 * credentials the gateway consumed, identity headers and the forwarding metadata the edge owns.
 */
function forwardableHeaders(
  rawHeaders: readonly string[],
  options: { readonly upgrade: boolean; readonly cookieName: string },
): Map<string, string[]> {
  const nominated = connectionTokens(rawHeaders);
  const result = new Map<string, string[]>();
  const add = (name: string, value: string): void => {
    const existing = result.get(name);
    if (existing) existing.push(value);
    else result.set(name, [value]);
  };
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    const value = rawHeaders[index + 1] ?? "";
    if (name === "connection") continue;
    if (LOOPBACK_HEADER === name || EDGE_OWNED.has(name) || IDENTITY_HEADERS.has(name) || name === "authorization") continue;
    if (HOP_BY_HOP.has(name)) {
      if (!(options.upgrade && name === "upgrade")) continue;
    } else if (nominated.has(name)) {
      continue;
    }
    if (name === "cookie") {
      const stripped = stripCookie(value, options.cookieName);
      if (stripped.length > 0) add("cookie", stripped);
      continue;
    }
    add(name, value);
  }
  return result;
}

function edgeOwnedHeaders(
  request: IncomingMessage,
  endpoint: BridgeEndpoint,
  forwarded: Map<string, string[]>,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, values] of forwarded) {
    headers[name] = values.length === 1 ? values[0] : values;
  }
  const host = headerValue(request.rawHeaders, "host");
  const remote = request.socket.remoteAddress;
  if (remote) headers["x-forwarded-for"] = remote.startsWith("::ffff:") ? remote.slice(7) : remote;
  if (host) headers["x-forwarded-host"] = host;
  headers["x-forwarded-proto"] = (request.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  headers[LOOPBACK_NAME] = endpoint.secret;
  return headers;
}

function responseHeaders(upstream: IncomingMessage): Record<string, string | string[]> {
  const nominated = connectionTokens(upstream.rawHeaders);
  const headers: Record<string, string | string[]> = {};
  for (let index = 0; index + 1 < upstream.rawHeaders.length; index += 2) {
    const name = (upstream.rawHeaders[index] ?? "").toLowerCase();
    const value = upstream.rawHeaders[index + 1] ?? "";
    if (name === "connection" || HOP_BY_HOP.has(name) || nominated.has(name)) continue;
    const existing = headers[name];
    if (existing === undefined) headers[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headers[name] = [existing, value];
  }
  return headers;
}

function buildUpgradeHead(request: IncomingMessage, endpoint: BridgeEndpoint, cookieName: string): Buffer {
  const headers = edgeOwnedHeaders(request, endpoint, forwardableHeaders(request.rawHeaders, { upgrade: true, cookieName }));
  headers["connection"] = "Upgrade";
  if (headers["upgrade"] === undefined) headers["upgrade"] = "websocket";
  const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`];
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) lines.push(`${name}: ${entry}`);
    } else {
      lines.push(`${name}: ${value}`);
    }
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

function rawResponse(page: EdgePage): Buffer {
  const body = Buffer.from(page.body, "utf8");
  const lines = [`HTTP/1.1 ${page.status} ${STATUS_TEXT[page.status] ?? "Error"}`];
  const headers: Record<string, string> = { ...page.headers, "content-length": String(body.length), connection: "close" };
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  return Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), body]);
}

function sendPage(response: ServerResponse, page: EdgePage): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(page.status, { ...page.headers, "content-length": String(Buffer.byteLength(page.body)) });
  response.end(page.body);
}

function sendAuthFailure(response: ServerResponse, failure: BrowserAuthFailure): void {
  const reply = toAuthFailureResponse(failure);
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(reply.status, { ...reply.headers, "content-length": String(Buffer.byteLength(reply.body)) });
  response.end(reply.body);
}

function rejectSocket(socket: Duplex, page: EdgePage): void {
  if (socket.destroyed) return;
  socket.end(rawResponse(page));
}

// The bridge accepts half-open connections and only reclaims the yamux stream on close, so an aborted browser
// must reach it as a reset rather than a FIN.
function abortUpstream(upstream: ClientRequest): void {
  const socket = upstream.socket;
  if (socket && !socket.destroyed) socket.resetAndDestroy();
  if (!upstream.destroyed) upstream.destroy();
}

export function createEdgeServer(deps: EdgeDeps): Server {
  const cookieName = deps.config.auth?.cookieName ?? DEFAULT_COOKIE_NAME;
  const authenticator = buildAuthenticator(deps.config, deps.log);
  const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;

  function proxyHttp(request: IncomingMessage, response: ServerResponse, endpoint: BridgeEndpoint): void {
    let done = false;
    let headerTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHeaderTimer = (): void => {
      if (headerTimer === null) return;
      clearTimeout(headerTimer);
      headerTimer = null;
    };
    const headers = edgeOwnedHeaders(request, endpoint, forwardableHeaders(request.rawHeaders, { upgrade: false, cookieName }));
    const upstream = httpRequest({
      host: "127.0.0.1",
      port: endpoint.port,
      method: request.method ?? "GET",
      path: request.url ?? "/",
      headers: { ...headers, connection: "close" },
      setHost: false,
      agent: false,
    });
    const failBeforeResponse = (page: EdgePage): void => {
      if (done) return;
      done = true;
      clearHeaderTimer();
      abortUpstream(upstream);
      if (response.headersSent) response.destroy();
      else sendPage(response, page);
    };
    headerTimer = setTimeout(() => failBeforeResponse(gatewayTimeoutPage()), timeoutMs);
    upstream.on("response", (upstreamResponse) => {
      clearHeaderTimer();
      if (done) {
        upstreamResponse.destroy();
        return;
      }
      done = true;
      const abortClient = (): void => {
        if (!response.writableEnded) response.destroy();
      };
      upstreamResponse.on("error", abortClient);
      upstreamResponse.on("close", () => {
        if (!upstreamResponse.complete) abortClient();
      });
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, responseHeaders(upstreamResponse));
      upstreamResponse.pipe(response);
    });
    upstream.on("error", () => {
      if (!done) failBeforeResponse(badGatewayPage());
      else if (!response.writableEnded) response.destroy();
    });
    request.on("aborted", () => {
      abortUpstream(upstream);
      if (!response.writableEnded) response.destroy();
    });
    response.on("close", () => {
      clearHeaderTimer();
      if (!response.writableFinished) abortUpstream(upstream);
    });
    request.pipe(upstream);
  }

  function forwardUpgrade(request: IncomingMessage, client: Duplex, head: Buffer, endpoint: BridgeEndpoint): void {
    client.pause();
    const upstream = netConnect({ host: "127.0.0.1", port: endpoint.port });
    upstream.setNoDelay(true);
    let connected = false;
    let finished = false;
    const timer = setTimeout(() => {
      if (connected || finished) return;
      finished = true;
      upstream.destroy();
      rejectSocket(client, gatewayTimeoutPage());
    }, timeoutMs);
    upstream.once("connect", () => {
      if (finished) {
        upstream.destroy();
        return;
      }
      connected = true;
      clearTimeout(timer);
      upstream.write(buildUpgradeHead(request, endpoint, cookieName));
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", () => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      if (connected) client.destroy();
      else rejectSocket(client, badGatewayPage());
    });
    client.on("error", () => {
      if (!upstream.destroyed) upstream.resetAndDestroy();
    });
    client.once("close", () => {
      clearTimeout(timer);
      if (!upstream.destroyed) upstream.resetAndDestroy();
    });
    upstream.once("close", () => {
      clearTimeout(timer);
      if (!client.destroyed) client.destroy();
    });
  }

  async function handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!authenticator) {
      request.resume();
      sendPage(response, unavailablePage());
      return;
    }
    const auth = await authenticator.authenticate(request.headers);
    if (request.destroyed || response.destroyed) return;
    if (!auth.ok) {
      request.resume();
      sendAuthFailure(response, auth);
      return;
    }
    const current = deps.status();
    const endpoint = deps.endpoint();
    if (current.state !== "open" || endpoint === null) {
      request.resume();
      sendPage(response, reconnectPage());
      return;
    }
    proxyHttp(request, response, endpoint);
  }

  async function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => {});
    if (!authenticator) {
      rejectSocket(socket, unavailablePage());
      return;
    }
    const auth = await authenticator.authenticate(request.headers);
    if (socket.destroyed) return;
    if (!auth.ok) {
      const failure = toAuthFailureResponse(auth);
      rejectSocket(socket, { status: failure.status, headers: failure.headers, body: failure.body });
      return;
    }
    const current = deps.status();
    const endpoint = deps.endpoint();
    if (current.state !== "open" || endpoint === null) {
      rejectSocket(socket, reconnectPage());
      return;
    }
    forwardUpgrade(request, socket, head, endpoint);
  }

  const server = createServer((request, response) => {
    void handleHttp(request, response);
  });
  server.on("upgrade", (request, socket, head) => {
    void handleUpgrade(request, socket, head);
  });
  server.headersTimeout = 10_000;
  return server;
}

export function listenEdge(deps: EdgeDeps): Promise<ListeningEdgeServer> {
  const server = createEdgeServer(deps);
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.config.edge.port, deps.config.edge.host, () => {
      server.removeListener("error", reject);
      const address = server.address() as AddressInfo | null;
      resolve({
        server,
        port: address?.port ?? deps.config.edge.port,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
