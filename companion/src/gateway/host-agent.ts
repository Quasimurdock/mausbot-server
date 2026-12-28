// Per-host agent for the web gateway's sandboxes: the controller speaks mTLS to this process, and this process is the
// only thing that talks to the host's `SandboxProvider`. The agent holds no long-lived device credential (no psk, no
// device token, no enrollment bundle): it proxies sandbox lifecycle calls and nothing else, so a compromised agent
// cannot impersonate an identity at the origin. Every call is audited without credentials.
//
// Wire contract (JSON over HTTPS, POST only):
//   POST /v1/ensure   body SandboxSpec            → 200 SandboxInfo
//   POST /v1/start    body { name: string }       → 200 SandboxInfo
//   POST /v1/stop     body { name: string }       → 200 { ok: true }
//   POST /v1/remove   body { name: string }       → 200 { ok: true }
//   POST /v1/inspect  body { name: string }       → 200 SandboxInfo
// Errors are { error: { code: string, message: string } } with a stable HTTP status (400, 401, 403, 404, 405, 408,
// 413, 500, 504). The server listens on loopback only, requires a client certificate chained to the configured
// controller CA with the clientAuth extended key usage, and rejects unknown fields, oversized bodies and slow bodies.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { RequestOptions as HttpsRequestOptions, Server as HttpsServer } from "node:https";
import type { Socket } from "node:net";
import type { PeerCertificate, SecureContextOptions, TLSSocket } from "node:tls";
import { urlToHttpOptions } from "node:url";

import { parseSandboxLimits, SandboxLimitError, type SandboxLimits } from "./limits.ts";
import {
  sandboxName,
  type SandboxInfo,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from "./sandbox.ts";

export type HostAgentOperation = "ensure" | "start" | "stop" | "remove" | "inspect";

/** The five lifecycle routes. `ensure` carries a SandboxSpec; the other four carry `{ name }`. */
export const HOST_AGENT_ROUTES: Readonly<Record<HostAgentOperation, string>> = {
  ensure: "/v1/ensure",
  start: "/v1/start",
  stop: "/v1/stop",
  remove: "/v1/remove",
  inspect: "/v1/inspect",
};

const ROUTE_OPERATIONS = new Map<string, HostAgentOperation>(
  (Object.entries(HOST_AGENT_ROUTES) as [HostAgentOperation, string][]).map(([operation, path]) => [path, operation]),
);

/** One JSON line per log event, same shape as the gateway process log. */
export type HostAgentLog = (event: string, fields?: Record<string, unknown>) => void;

export type HostAgentAuditKind = "operation" | "auth_failure";
export type HostAgentAuditOutcome = "ok" | "rejected" | "failed";

/**
 * One structured audit record. Free-form fields never hold credentials, certificate material or request bodies:
 * `sandbox` is the deterministic sandbox name (or `sandboxName(identityId)` derived after validation) and `identity`
 * is a bounded identity label. `status` is 0 when the failure happened before an HTTP response (TLS handshake).
 */
export interface HostAgentAuditEvent {
  readonly kind: HostAgentAuditKind;
  readonly at: number;
  readonly op: HostAgentOperation | "unknown";
  readonly outcome: HostAgentAuditOutcome;
  readonly status: number;
  /** Stable error code, e.g. `forbidden`, `invalid_request`, `payload_too_large`, `provider_error`, `tls_rejected`. */
  readonly error?: string;
  /** Authentication failure category (e.g. `no_client_certificate`, `certificate_purpose`), never certificate text. */
  readonly reason?: string;
  readonly sandbox?: string;
  readonly identity?: string;
  readonly durationMs?: number;
}

export type HostAgentAudit = (event: HostAgentAuditEvent) => void;

export interface HostAgentTlsOptions {
  /** Server private key (PEM). */
  readonly key: NonNullable<SecureContextOptions["key"]>;
  /** Server certificate chain (PEM). */
  readonly cert: NonNullable<SecureContextOptions["cert"]>;
  /** Trusted controller CA bundle: a client certificate must chain to one of these and carry the clientAuth usage. */
  readonly ca: NonNullable<SecureContextOptions["ca"]>;
  readonly minVersion?: SecureContextOptions["minVersion"];
  readonly maxVersion?: SecureContextOptions["maxVersion"];
}

export interface HostAgentOptions {
  readonly provider: SandboxProvider;
  readonly tls: HostAgentTlsOptions;
  /** Loopback address to bind; defaults to `127.0.0.1`. Anything else is refused. */
  readonly host?: string;
  /** Requested port; defaults to 0, which lets the OS choose a free port. */
  readonly port?: number;
  /** When non-empty, the controller certificate must carry one of these CN or SAN DNS/IP names. */
  readonly allowedClients?: readonly string[];
  readonly audit?: HostAgentAudit;
  readonly log?: HostAgentLog;
  /** Maximum request body, in bytes. Defaults to 64 KiB. */
  readonly maxBodyBytes?: number;
  /** Maximum time to receive a request's headers and body, and the http server's own request timeout. */
  readonly requestTimeoutMs?: number;
  /** Maximum time a provider call may take before the agent answers 504. */
  readonly operationTimeoutMs?: number;
  readonly now?: () => number;
}

export interface HostAgentEndpoint {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface HostAgentServer {
  readonly server: HttpsServer;
  readonly endpoint: HostAgentEndpoint | null;
  listen(port?: number): Promise<HostAgentEndpoint>;
  /** Stops listening and destroys every open connection, so a replacement agent can bind the same port. */
  close(): Promise<void>;
}

export interface RemoteSandboxProviderOptions {
  /** Base `https:` URL of the host agent, e.g. `https://127.0.0.1:8443`. */
  readonly url: string;
  /** Trusted server CA bundle (PEM) used to verify the host agent's certificate. */
  readonly ca: NonNullable<SecureContextOptions["ca"]>;
  /** Controller client certificate (PEM), issued by the controller CA the agent trusts, with the clientAuth usage. */
  readonly cert: NonNullable<SecureContextOptions["cert"]>;
  /** Controller private key (PEM). Never logged, audited or included in an error message. */
  readonly key: NonNullable<SecureContextOptions["key"]>;
  /** Total per-request deadline in ms. Defaults to 200000. */
  readonly timeoutMs?: number;
  /**
   * Verification name when it differs from the URL host. For an IP literal URL no SNI is sent and Node verifies the
   * certificate's IP SAN against the URL host; pass a DNS name here to verify a DNS SAN instead.
   */
  readonly servername?: string;
  /** Overrides Node's hostname/IP SAN check; when set, the caller is responsible for the verification. */
  readonly checkServerIdentity?: NonNullable<HttpsRequestOptions["checkServerIdentity"]>;
}

export class HostAgentClientError extends Error {
  readonly op: HostAgentOperation;
  readonly code: string;
  readonly status: number | undefined;

  constructor(op: HostAgentOperation, code: string, message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "HostAgentClientError";
    this.op = op;
    this.code = code;
    this.status = status;
  }
}

const CLIENT_AUTH_OID = "1.3.6.1.5.5.7.3.2";
const SANDBOX_STATES: readonly SandboxState[] = ["missing", "stopped", "starting", "running", "failed"];
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 180_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 200_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const IDENTITY_ID_MAX = 128;
const IMAGE_MAX = 512;
const HOST_MAX = 253;
const MAX_CPUS = 1024;
const MAX_MEMORY_MB = 1_048_576;
const IDENTITY_LABEL_MAX = 48;
const SANDBOX_NAME_PATTERN = /^omb-gw-[0-9a-f]{12}$/;

const SPEC_FIELDS: ReadonlySet<string> = new Set(["identityId", "image", "egress", "edgePort", "cpus", "memoryMb", "limits"]);
const EGRESS_FIELDS: ReadonlySet<string> = new Set(["host", "port"]);
const NAME_FIELDS: ReadonlySet<string> = new Set(["name"]);
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  return /\s/.test(value) || hasControlChar(value);
}

function stripControlChars(value: string, replacement: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? replacement : char;
  }
  return out;
}

const defaultHostAgentLog: HostAgentLog = (event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
};

export type Validation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const accept = <T>(value: T): Validation<T> => ({ ok: true, value });
const refuse = (message: string): Validation<never> => ({ ok: false, message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function describeKey(key: string): string {
  const cleaned = key.replace(/[^\w.-]/g, "?").slice(0, 40);
  return cleaned.length === 0 ? "<empty>" : cleaned;
}

function unknownField(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

function parseJsonBody(text: string): Validation<unknown> {
  if (text.trim().length === 0) return refuse("request body must not be empty");
  try {
    return accept(JSON.parse(text) as unknown);
  } catch {
    return refuse("request body must be valid JSON");
  }
}

export function parseSpecBody(raw: unknown): Validation<SandboxSpec> {
  if (!isRecord(raw)) return refuse("request body must be a JSON object");
  const extra = unknownField(raw, SPEC_FIELDS);
  if (extra !== null) return refuse(`unknown field: ${describeKey(extra)}`);

  const identityId = raw.identityId;
  if (
    typeof identityId !== "string" ||
    identityId.trim().length === 0 ||
    identityId.length > IDENTITY_ID_MAX ||
    hasControlChar(identityId)
  ) {
    return refuse(`identityId must be a non-empty string of at most ${IDENTITY_ID_MAX} printable characters`);
  }

  const image = raw.image;
  if (typeof image !== "string" || image.length === 0 || image.length > IMAGE_MAX || hasWhitespaceOrControl(image)) {
    return refuse(`image must be a non-empty reference of at most ${IMAGE_MAX} characters without whitespace`);
  }

  const egress = raw.egress;
  if (!isRecord(egress)) return refuse("egress must be an object");
  const egressExtra = unknownField(egress, EGRESS_FIELDS);
  if (egressExtra !== null) return refuse(`unknown field: egress.${describeKey(egressExtra)}`);

  const host = egress.host;
  if (typeof host !== "string" || host.length === 0 || host.length > HOST_MAX || hasWhitespaceOrControl(host)) {
    return refuse(`egress.host must be a string of 1..${HOST_MAX} characters without whitespace`);
  }
  const port = egress.port;
  if (!isPort(port)) return refuse("egress.port must be an integer between 1 and 65535");

  const edgePort = raw.edgePort;
  if (!isPort(edgePort)) return refuse("edgePort must be an integer between 1 and 65535");

  let cpus: number | undefined;
  if (raw.cpus !== undefined) {
    if (typeof raw.cpus !== "number" || !Number.isFinite(raw.cpus) || raw.cpus <= 0 || raw.cpus > MAX_CPUS) {
      return refuse(`cpus must be a positive number no greater than ${MAX_CPUS}`);
    }
    cpus = raw.cpus;
  }

  let memoryMb: number | undefined;
  if (raw.memoryMb !== undefined) {
    if (
      typeof raw.memoryMb !== "number" ||
      !Number.isFinite(raw.memoryMb) ||
      raw.memoryMb <= 0 ||
      raw.memoryMb > MAX_MEMORY_MB
    ) {
      return refuse(`memoryMb must be a positive number no greater than ${MAX_MEMORY_MB}`);
    }
    memoryMb = raw.memoryMb;
  }

  let limits: SandboxLimits | undefined;
  if (raw.limits !== undefined) {
    try {
      limits = parseSandboxLimits(raw.limits);
    } catch (error) {
      return refuse(error instanceof SandboxLimitError ? error.message : "limits are invalid");
    }
  }

  return accept({
    identityId,
    image,
    egress: { host, port },
    edgePort,
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(limits !== undefined ? { limits } : {}),
  });
}

function parseNameBody(raw: unknown): Validation<string> {
  if (!isRecord(raw)) return refuse("request body must be a JSON object");
  const extra = unknownField(raw, NAME_FIELDS);
  if (extra !== null) return refuse(`unknown field: ${describeKey(extra)}`);
  const name = raw.name;
  if (typeof name !== "string" || !SANDBOX_NAME_PATTERN.test(name)) {
    return refuse("name must be a sandbox name (omb-gw- followed by 12 lowercase hex digits)");
  }
  return accept(name);
}

function shortIdentity(identityId: string): string {
  return identityId.length <= IDENTITY_LABEL_MAX ? identityId : identityId.slice(0, IDENTITY_LABEL_MAX);
}

function authorizationErrorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  return "";
}

function classifyAuthorizationError(value: unknown): string {
  const text = authorizationErrorText(value).toUpperCase();
  if (text.length === 0) return "unauthenticated";
  if (text.includes("EXPIRED")) return "certificate_expired";
  if (text.includes("NOT_YET_VALID")) return "certificate_not_yet_valid";
  if (text.includes("PURPOSE")) return "certificate_purpose";
  if (
    text.includes("SELF_SIGNED") ||
    text.includes("UNABLE_TO_VERIFY") ||
    text.includes("UNABLE_TO_GET_ISSUER") ||
    text.includes("CERT_UNTRUSTED") ||
    text.includes("CERT_SIGNATURE_FAILURE") ||
    text.includes("CERT_REVOKED")
  ) {
    return "certificate_untrusted";
  }
  return "certificate_rejected";
}

function classifyTlsClientError(error: unknown, socket: TLSSocket | null): string {
  const authorization = socket ? authorizationErrorText(socket.authorizationError) : "";
  if (authorization.length > 0) return classifyAuthorizationError(authorization);
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = error instanceof Error ? error.message : "";
  if (code === "ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE" || /did not return a certificate/i.test(message)) {
    return "no_client_certificate";
  }
  return "tls_handshake_failed";
}

function clientNames(peer: PeerCertificate): string[] {
  const names: string[] = [];
  const commonName = peer.subject?.CN;
  if (typeof commonName === "string") names.push(commonName);
  else if (Array.isArray(commonName)) names.push(...commonName);
  for (const part of (peer.subjectaltname ?? "").split(",")) {
    const entry = part.trim();
    const separator = entry.indexOf(":");
    if (separator > 0) names.push(entry.slice(separator + 1).trim());
  }
  return names;
}
type AuthResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly error: "unauthenticated" | "forbidden";
      readonly reason: string;
      readonly message: string;
    };

function authenticate(socket: TLSSocket, allowedClients: readonly string[]): AuthResult {
  if (!socket.authorized) {
    return {
      ok: false,
      status: 401,
      error: "unauthenticated",
      reason: classifyAuthorizationError(socket.authorizationError),
      message: "client certificate is not trusted",
    };
  }
  const peer = socket.getPeerCertificate(true);
  if (!peer || !peer.raw || peer.raw.length === 0) {
    return {
      ok: false,
      status: 401,
      error: "unauthenticated",
      reason: "no_client_certificate",
      message: "client certificate is missing",
    };
  }
  const usage = peer.ext_key_usage;
  if (!Array.isArray(usage) || !usage.includes(CLIENT_AUTH_OID)) {
    return {
      ok: false,
      status: 403,
      error: "forbidden",
      reason: "certificate_purpose",
      message: "controller certificate must be issued for clientAuth",
    };
  }
  if (allowedClients.length > 0) {
    const names = clientNames(peer);
    if (!allowedClients.some((allowed) => names.includes(allowed))) {
      return {
        ok: false,
        status: 403,
        error: "forbidden",
        reason: "client_not_allowed",
        message: "controller certificate identity is not allowed",
      };
    }
  }
  return { ok: true };
}

function operationFromUrl(rawUrl: string | undefined): HostAgentOperation | null {
  const path = (rawUrl ?? "/").split("?")[0];
  return ROUTE_OPERATIONS.get(path) ?? null;
}

function sendJson(response: ServerResponse, status: number, body: unknown, close = false): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(close ? { connection: "close" } : {}),
    });
    response.end(JSON.stringify(body ?? null));
  } catch {
    response.destroy();
  }
}

function sendError(response: ServerResponse, status: number, code: string, message: string, close = false): void {
  sendJson(response, status, { error: { code, message } }, close);
}

function redactSecrets(text: string): string {
  return text
    .replace(/omb_[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/\b(psk|token|secret|password|passphrase|key)\s*[:=]\s*\S+/gi, "$1=[redacted]");
}

function safeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line =
    text
      .split(/[\r\n]+/)
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? "provider failed";
  return redactSecrets(stripControlChars(line, " ")).slice(0, 200);
}

type BodyResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly code: "payload_too_large" | "request_timeout" | "request_aborted";
      readonly message: string;
    };

function readBody(request: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("aborted", onAborted);
      request.off("error", onError);
    };
    const finish = (result: BodyResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        request.pause();
        finish({ ok: false, code: "payload_too_large", message: `request body exceeds ${maxBytes} bytes` });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish({ ok: true, value: Buffer.concat(chunks).toString("utf8") });
    const onAborted = () => finish({ ok: false, code: "request_aborted", message: "request was aborted" });
    const onError = () => finish({ ok: false, code: "request_aborted", message: "request was aborted" });

    timer = setTimeout(() => {
      finish({ ok: false, code: "request_timeout", message: "request body was not received in time" });
    }, timeoutMs);
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("aborted", onAborted);
    request.on("error", onError);
  });
}

class OperationTimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutError: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, rejectLater) => {
        timer = setTimeout(() => rejectLater(timeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function positiveNumber(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`host-agent: ${name} must be a positive number`);
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`host-agent: ${name} must be a positive integer`);
  return value;
}
export function createHostAgentServer(options: HostAgentOptions): HostAgentServer {
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new RangeError("host-agent: host must be a loopback address (127.0.0.1, ::1 or localhost)");
  }
  const maxBodyBytes = positiveInteger(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES, "maxBodyBytes");
  const requestTimeoutMs = positiveNumber(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
  const operationTimeoutMs = positiveNumber(
    options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS,
    "operationTimeoutMs",
  );
  const allowedClients = [...(options.allowedClients ?? [])];
  const log = options.log ?? defaultHostAgentLog;
  const audit: HostAgentAudit = options.audit ?? ((event) => log("host_agent_audit", { ...event }));
  const now = options.now ?? (() => Date.now());
  const provider = options.provider;

  const record = (event: HostAgentAuditEvent): void => {
    try {
      audit(event);
    } catch {
      // An injected audit sink failing must not take the agent down or change the outcome of a request.
    }
  };

  const sockets = new Set<Socket>();
  let endpoint: HostAgentEndpoint | null = null;
  let listening = false;
  let closing: Promise<void> | null = null;

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const startedAt = now();
    const elapsed = (): number => Math.max(0, now() - startedAt);
    request.on("error", () => {});

    const socket = request.socket as TLSSocket;
    const auth = authenticate(socket, allowedClients);
    if (!auth.ok) {
      record({
        kind: "auth_failure",
        at: now(),
        op: operationFromUrl(request.url) ?? "unknown",
        outcome: "rejected",
        status: auth.status,
        error: auth.error,
        reason: auth.reason,
        durationMs: elapsed(),
      });
      sendError(response, auth.status, auth.error, auth.message);
      return;
    }

    const op = operationFromUrl(request.url);
    if (!op) {
      record({
        kind: "operation",
        at: now(),
        op: "unknown",
        outcome: "rejected",
        status: 404,
        error: "not_found",
        durationMs: elapsed(),
      });
      sendError(response, 404, "not_found", "unknown operation");
      return;
    }

    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      record({
        kind: "operation",
        at: now(),
        op,
        outcome: "rejected",
        status: 405,
        error: "method_not_allowed",
        durationMs: elapsed(),
      });
      sendError(response, 405, "method_not_allowed", "use POST");
      return;
    }

    const declaredLength = Number(request.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      request.pause();
      record({
        kind: "operation",
        at: now(),
        op,
        outcome: "rejected",
        status: 413,
        error: "payload_too_large",
        durationMs: elapsed(),
      });
      sendError(response, 413, "payload_too_large", `request body exceeds ${maxBodyBytes} bytes`, true);
      return;
    }

    const body = await readBody(request, maxBodyBytes, requestTimeoutMs);
    if (!body.ok) {
      const status = body.code === "payload_too_large" ? 413 : body.code === "request_timeout" ? 408 : 0;
      record({
        kind: "operation",
        at: now(),
        op,
        outcome: "rejected",
        status,
        error: body.code,
        durationMs: elapsed(),
      });
      if (status > 0) {
        sendError(response, status, body.code, body.message, body.code === "payload_too_large");
      }
      return;
    }

    const parsed = parseJsonBody(body.value);
    if (!parsed.ok) {
      record({
        kind: "operation",
        at: now(),
        op,
        outcome: "rejected",
        status: 400,
        error: "invalid_json",
        durationMs: elapsed(),
      });
      sendError(response, 400, "invalid_json", parsed.message);
      return;
    }

    const rejectInvalid = (message: string): void => {
      record({
        kind: "operation",
        at: now(),
        op,
        outcome: "rejected",
        status: 400,
        error: "invalid_request",
        durationMs: elapsed(),
      });
      sendError(response, 400, "invalid_request", message);
    };

    let pending: Promise<SandboxInfo | void>;
    let sandbox: string;
    let identity: string | undefined;
    if (op === "ensure") {
      const validated = parseSpecBody(parsed.value);
      if (!validated.ok) {
        rejectInvalid(validated.message);
        return;
      }
      const spec = validated.value;
      sandbox = sandboxName(spec.identityId);
      identity = shortIdentity(spec.identityId);
      pending = provider.ensure(spec);
    } else {
      const validated = parseNameBody(parsed.value);
      if (!validated.ok) {
        rejectInvalid(validated.message);
        return;
      }
      const name = validated.value;
      sandbox = name;
      pending =
        op === "start"
          ? provider.start(name)
          : op === "stop"
            ? provider.stop(name).then(() => undefined)
            : op === "remove"
              ? provider.remove(name).then(() => undefined)
              : provider.inspect(name);
    }

    const auditBase = {
      kind: "operation" as const,
      op,
      sandbox,
      ...(identity !== undefined ? { identity } : {}),
    };

    let result: SandboxInfo | void;
    try {
      result = await withTimeout(pending, operationTimeoutMs, () => new OperationTimeoutError());
    } catch (error) {
      if (error instanceof OperationTimeoutError) {
        record({
          ...auditBase,
          at: now(),
          outcome: "failed",
          status: 504,
          error: "operation_timeout",
          durationMs: elapsed(),
        });
        sendError(response, 504, "operation_timeout", `operation exceeded ${operationTimeoutMs} ms`);
        return;
      }
      record({
        ...auditBase,
        at: now(),
        outcome: "failed",
        status: 500,
        error: "provider_error",
        durationMs: elapsed(),
      });
      sendError(response, 500, "provider_error", safeMessage(error));
      return;
    }

    if (op === "ensure" || op === "start" || op === "inspect") {
      if (result === undefined || result === null || typeof result !== "object") {
        record({
          ...auditBase,
          at: now(),
          outcome: "failed",
          status: 500,
          error: "provider_error",
          durationMs: elapsed(),
        });
        sendError(response, 500, "provider_error", "provider returned no sandbox info");
        return;
      }
    }

    record({
      ...auditBase,
      at: now(),
      outcome: "ok",
      status: 200,
      durationMs: elapsed(),
    });
    if (op === "stop" || op === "remove") sendJson(response, 200, { ok: true });
    else sendJson(response, 200, result);
  };

  const server = createHttpsServer(
    {
      key: options.tls.key,
      cert: options.tls.cert,
      ca: options.tls.ca,
      requestCert: true,
      rejectUnauthorized: true,
      ...(options.tls.minVersion !== undefined ? { minVersion: options.tls.minVersion } : {}),
      ...(options.tls.maxVersion !== undefined ? { maxVersion: options.tls.maxVersion } : {}),
    },
    (request, response) => {
      void handleRequest(request, response).catch(() => {
        sendError(response, 500, "internal_error", "internal error");
      });
    },
  );

  server.headersTimeout = requestTimeoutMs;
  server.requestTimeout = requestTimeoutMs;

  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });

  server.on("tlsClientError", (error: Error, tlsSocket: TLSSocket) => {
    record({
      kind: "auth_failure",
      at: now(),
      op: "unknown",
      outcome: "rejected",
      status: 0,
      error: "tls_rejected",
      reason: classifyTlsClientError(error, tlsSocket),
    });
  });

  const listen = async (port = options.port ?? 0): Promise<HostAgentEndpoint> => {
    if (listening) throw new Error("host-agent: server is already listening");
    await new Promise<void>((resolve, rejectLater) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        rejectLater(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("host-agent: unexpected listen address");
    listening = true;
    const authority = address.address.includes(":") ? `[${address.address}]` : address.address;
    endpoint = { host: address.address, port: address.port, url: `https://${authority}:${address.port}` };
    return endpoint;
  };

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      if (listening) {
        listening = false;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
      endpoint = null;
    })();
    return closing;
  };

  return {
    server,
    get endpoint() {
      return endpoint;
    },
    listen,
    close,
  };
}
function parseSandboxInfo(op: HostAgentOperation, value: unknown): SandboxInfo {
  if (!isRecord(value)) {
    throw new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned a non-object response`);
  }
  const { name, state, edge, detail } = value;
  if (typeof name !== "string" || !SANDBOX_NAME_PATTERN.test(name)) {
    throw new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned an invalid sandbox name`);
  }
  if (typeof state !== "string" || !SANDBOX_STATES.includes(state as SandboxState)) {
    throw new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned an invalid sandbox state`);
  }
  let parsedEdge: SandboxInfo["edge"] = null;
  if (edge !== undefined && edge !== null) {
    if (!isRecord(edge) || typeof edge.host !== "string" || !isPort(edge.port)) {
      throw new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned an invalid sandbox edge`);
    }
    parsedEdge = { host: edge.host, port: edge.port };
  }
  if (detail !== undefined && typeof detail !== "string") {
    throw new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned an invalid sandbox detail`);
  }
  return {
    name,
    state: state as SandboxState,
    edge: parsedEdge,
    ...(typeof detail === "string" ? { detail } : {}),
  };
}

function parseErrorBody(text: string): { code: string; message: string } {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null;
    const code =
      typeof parsed?.error?.code === "string" && parsed.error.code.length > 0
        ? parsed.error.code.slice(0, 64)
        : "http_error";
    const message = typeof parsed?.error?.message === "string" ? parsed.error.message.slice(0, 200) : "";
    return { code, message };
  } catch {
    return { code: "http_error", message: "" };
  }
}

const CERTIFICATE_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_SIGNATURE_FAILURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "INVALID_PURPOSE",
]);

function mapTransportError(op: HostAgentOperation, error: unknown): HostAgentClientError {
  if (error instanceof HostAgentClientError) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error);
  if (CERTIFICATE_ERROR_CODES.has(code) || /certificate|self[- ]signed|altname|unable to verify/i.test(message)) {
    return new HostAgentClientError(
      op,
      "server_certificate_invalid",
      `host-agent ${op} failed server certificate verification (${code || "TLS error"})`,
      undefined,
      { cause: error },
    );
  }
  const detail = (code || message).slice(0, 160);
  return new HostAgentClientError(
    op,
    "connection_failed",
    `host-agent ${op} connection failed (${detail})`,
    undefined,
    { cause: error },
  );
}

/**
 * The controller-side provider: same SandboxProvider semantics as a local provider, over mTLS to a host agent.
 * The server certificate is verified against `ca` (IP SAN for an IP-literal URL, or `servername` when given) and the
 * controller presents `cert`/`key`. Every failure is a HostAgentClientError with a stable `code`; requests are
 * bounded by `timeoutMs` and connections are not kept alive between calls.
 */
export function createRemoteSandboxProvider(options: RemoteSandboxProviderOptions): SandboxProvider {
  let base: URL;
  try {
    base = new URL(options.url);
  } catch {
    throw new TypeError("host-agent: url must be a valid https URL");
  }
  if (base.protocol !== "https:") throw new TypeError("host-agent: url must use https:");
  if (base.username !== "" || base.password !== "") {
    throw new TypeError("host-agent: url must not contain credentials");
  }
  const timeoutMs = positiveNumber(options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS, "timeoutMs");
  const pathPrefix = base.pathname.replace(/\/+$/, "");

  const send = <T>(op: HostAgentOperation, payload: unknown): Promise<T> => {
    const target = new URL(base.href);
    target.pathname = `${pathPrefix}${HOST_AGENT_ROUTES[op]}`;
    target.search = "";
    target.hash = "";
    const body = Buffer.from(JSON.stringify(payload), "utf8");

    return new Promise<T>((resolve, rejectLater) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const settle = (error: HostAgentClientError | null, value?: T): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (error) rejectLater(error);
        else resolve(value as T);
      };

      const request = httpsRequest(
        {
          ...urlToHttpOptions(target),
          method: "POST",
          agent: false,
          rejectUnauthorized: true,
          ca: options.ca,
          cert: options.cert,
          key: options.key,
          ...(options.servername !== undefined ? { servername: options.servername } : {}),
          ...(options.checkServerIdentity !== undefined
            ? { checkServerIdentity: options.checkServerIdentity }
            : {}),
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "content-length": String(body.length),
            connection: "close",
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              request.destroy();
              settle(
                new HostAgentClientError(
                  op,
                  "invalid_response",
                  `host-agent ${op} response exceeds ${MAX_RESPONSE_BYTES} bytes`,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              if (text.trim().length === 0) {
                settle(null, undefined as T);
                return;
              }
              try {
                settle(null, JSON.parse(text) as T);
              } catch {
                settle(
                  new HostAgentClientError(op, "invalid_response", `host-agent ${op} returned invalid JSON`, status),
                );
              }
              return;
            }
            const remote = parseErrorBody(text);
            const suffix = remote.message ? `${remote.code}: ${remote.message}` : remote.code;
            settle(
              new HostAgentClientError(
                op,
                remote.code,
                `host-agent ${op} rejected the request (${status} ${suffix})`,
                status,
              ),
            );
          });
          response.on("aborted", () =>
            settle(new HostAgentClientError(op, "connection_failed", `host-agent ${op} response was aborted`)),
          );
          response.on("error", (error) => settle(mapTransportError(op, error)));
        },
      );

      request.on("error", (error) => settle(mapTransportError(op, error)));
      timer = setTimeout(() => {
        const error = new HostAgentClientError(op, "timeout", `host-agent ${op} timed out after ${timeoutMs} ms`);
        request.destroy();
        settle(error);
      }, timeoutMs);
      request.end(body);
    });
  };

  const info = async (op: HostAgentOperation, payload: unknown): Promise<SandboxInfo> => {
    const value: unknown = await send<unknown>(op, payload);
    return parseSandboxInfo(op, value);
  };

  return {
    ensure: (spec) => info("ensure", spec),
    start: (name) => info("start", { name }),
    stop: async (name) => {
      await send<unknown>("stop", { name });
    },
    remove: async (name) => {
      await send<unknown>("remove", { name });
    },
    inspect: (name) => info("inspect", { name }),
  };
}
