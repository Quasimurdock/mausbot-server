// GW-702: the per-sandbox resource declaration and the browser-facing edge guard. Every default number lives here
// so the controller, the provider and the edge read one definition; nothing in this file is secret.
import { Transform } from "node:stream";

/** What one sandbox may consume on the host. Passed to the provider on `ensure`; defaults live in limits.ts. */
export interface SandboxLimits {
  readonly cpus: number;
  readonly memoryMb: number;
  readonly diskMb: number;
  readonly maxConnections: number;
  readonly bandwidthKbps: number;
}

/** One vCPU, 512 MiB RAM, 2 GiB disk, 128 TCP connections, 10 Mbit/s in each direction. */
export const DEFAULT_SANDBOX_LIMITS: Readonly<SandboxLimits> = Object.freeze({
  cpus: 1,
  memoryMb: 512,
  diskMb: 2048,
  maxConnections: 128,
  bandwidthKbps: 10_000,
});

/** A spec may ask for more, never past these ceilings: an absurd limit is refused, not handed to the runtime. */
export const SANDBOX_LIMIT_CEILING: Readonly<SandboxLimits> = Object.freeze({
  cpus: 64,
  memoryMb: 262_144,
  diskMb: 1_048_576,
  maxConnections: 65_535,
  bandwidthKbps: 10_000_000,
});

export const SANDBOX_LIMIT_FIELDS = ["cpus", "memoryMb", "diskMb", "maxConnections", "bandwidthKbps"] as const;
export type SandboxLimitField = (typeof SANDBOX_LIMIT_FIELDS)[number];

export type SandboxLimitCode =
  | "invalid_limit"
  | "connections_exhausted"
  | "bandwidth_exhausted"
  | "cpu_exhausted"
  | "memory_exhausted"
  | "disk_exhausted";

export class SandboxLimitError extends Error {
  readonly code: SandboxLimitCode;
  readonly resource: SandboxLimitField | null;
  readonly limit: number | null;
  readonly demand: number | null;

  constructor(
    code: SandboxLimitCode,
    resource: SandboxLimitField | null,
    message: string,
    limit: number | null = null,
    demand: number | null = null,
  ) {
    super(message);
    this.name = "SandboxLimitError";
    this.code = code;
    this.resource = resource;
    this.limit = limit;
    this.demand = demand;
  }
}

function describeKey(key: string): string {
  const cleaned = key.replace(/[^\w.-]/g, "?").slice(0, 40);
  return cleaned.length === 0 ? "<empty>" : cleaned;
}

function validLimitValue(field: SandboxLimitField, value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
  if (value > SANDBOX_LIMIT_CEILING[field]) return false;
  return field === "cpus" || Number.isInteger(value);
}

function invalidLimit(field: SandboxLimitField, value: unknown): SandboxLimitError {
  const kind = field === "cpus" ? "a positive number" : "a positive integer";
  return new SandboxLimitError(
    "invalid_limit",
    field,
    `sandbox limit ${field} must be ${kind} no greater than ${SANDBOX_LIMIT_CEILING[field]} (got ${
      typeof value === "number" && Number.isFinite(value) ? value : typeof value
    })`,
  );
}

function readLimitFields(raw: unknown): Partial<SandboxLimits> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SandboxLimitError("invalid_limit", null, "sandbox limits must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(SANDBOX_LIMIT_FIELDS as readonly string[]).includes(key)) {
      throw new SandboxLimitError("invalid_limit", null, `sandbox limits has unknown field: ${describeKey(key)}`);
    }
  }
  const fields: Partial<Record<SandboxLimitField, number>> = {};
  for (const field of SANDBOX_LIMIT_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (!validLimitValue(field, value)) throw invalidLimit(field, value);
    fields[field] = value;
  }
  return fields;
}

/** Fills unset fields from DEFAULT_SANDBOX_LIMITS and refuses a value outside the ceiling. */
export function resolveSandboxLimits(overrides: Partial<SandboxLimits> = {}): SandboxLimits {
  const fields = readLimitFields(overrides ?? {});
  return Object.freeze({ ...DEFAULT_SANDBOX_LIMITS, ...fields });
}

/** Reads an untrusted `limits` value (JSON from a controller or a persisted spec) into complete limits. */
export function parseSandboxLimits(raw: unknown): SandboxLimits {
  return Object.freeze({ ...DEFAULT_SANDBOX_LIMITS, ...readLimitFields(raw) });
}

export interface SandboxLimitSource {
  readonly limits?: Partial<SandboxLimits>;
  /** Pre-GW-702 single-field overrides; `limits` wins for the same resource. */
  readonly cpus?: number;
  readonly memoryMb?: number;
}

/** The limits a spec gets when the provider ensures it: declared limits, then legacy fields, then defaults. */
export function limitsForSpec(spec: SandboxLimitSource = {}): SandboxLimits {
  const declared = spec.limits === undefined ? {} : readLimitFields(spec.limits);
  const legacy: Record<string, unknown> = {};
  if (declared.cpus === undefined && spec.cpus !== undefined) legacy.cpus = spec.cpus;
  if (declared.memoryMb === undefined && spec.memoryMb !== undefined) legacy.memoryMb = spec.memoryMb;
  return Object.freeze({ ...DEFAULT_SANDBOX_LIMITS, ...readLimitFields(legacy), ...declared });
}

/** Log rotation defaults shared by reconcile and health writers: 5 MiB per file, the live one plus four backups. */
export const DEFAULT_LOG_ROTATION = Object.freeze({
  maxBytes: 5 * 1024 * 1024,
  keep: 5,
});

/** The browser-facing budget the edge applies to every request it forwards. */
export interface EdgeGuardLimits {
  readonly maxRequestBodyBytes: number;
  readonly maxRequestHeaderCount: number;
  readonly maxRequestHeaderBytes: number;
  /** Wall time a client gets to finish sending the request head. */
  readonly headerReadTimeoutMs: number;
  /** A connection that sends no bytes for this long is closed. */
  readonly idleConnectionTimeoutMs: number;
}

export const DEFAULT_EDGE_GUARD_LIMITS: Readonly<EdgeGuardLimits> = Object.freeze({
  maxRequestBodyBytes: 16 * 1024 * 1024,
  maxRequestHeaderCount: 100,
  maxRequestHeaderBytes: 16 * 1024,
  headerReadTimeoutMs: 10_000,
  idleConnectionTimeoutMs: 60_000,
});

export type EdgeLimitCode =
  | "body_too_large"
  | "too_many_headers"
  | "headers_too_large"
  | "header_timeout"
  | "idle_timeout";

const EDGE_STATUS: Readonly<Record<EdgeLimitCode, number>> = {
  body_too_large: 413,
  too_many_headers: 431,
  headers_too_large: 431,
  header_timeout: 408,
  idle_timeout: 408,
};

export class EdgeLimitError extends Error {
  readonly code: EdgeLimitCode;
  readonly status: number;
  readonly limit: number;
  readonly actual: number;

  constructor(code: EdgeLimitCode, limit: number, actual: number) {
    super(`edge limit: ${code} (limit ${limit}, actual ${actual})`);
    this.name = "EdgeLimitError";
    this.code = code;
    this.status = EDGE_STATUS[code];
    this.limit = limit;
    this.actual = actual;
  }
}

const EDGE_GUARD_FIELDS: readonly (keyof EdgeGuardLimits)[] = [
  "maxRequestBodyBytes",
  "maxRequestHeaderCount",
  "maxRequestHeaderBytes",
  "headerReadTimeoutMs",
  "idleConnectionTimeoutMs",
];

export function resolveEdgeGuardLimits(overrides: Partial<EdgeGuardLimits> = {}): EdgeGuardLimits {
  const resolved: Record<keyof EdgeGuardLimits, number> = { ...DEFAULT_EDGE_GUARD_LIMITS };
  for (const field of EDGE_GUARD_FIELDS) {
    const value = overrides[field];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`edge guard limit ${field} must be a positive integer`);
    }
    resolved[field] = value;
  }
  return Object.freeze(resolved);
}

/** The bytes a raw header list occupies: names, values and the four framing bytes (`: ` and CRLF) per header. */
export function headerBudgetBytes(rawHeaders: readonly string[]): number {
  let total = 0;
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    total += Buffer.byteLength(rawHeaders[index] ?? "", "utf8");
    total += Buffer.byteLength(rawHeaders[index + 1] ?? "", "utf8");
    total += 4;
  }
  return total;
}

/** Refuses a request head that exceeds the header-count or header-byte budget. `rawHeaders` is Node's flat name/value list. */
export function checkHeaderBudget(rawHeaders: readonly string[], limits: EdgeGuardLimits): EdgeLimitError | null {
  const count = Math.floor(rawHeaders.length / 2);
  if (count > limits.maxRequestHeaderCount) {
    return new EdgeLimitError("too_many_headers", limits.maxRequestHeaderCount, count);
  }
  const bytes = headerBudgetBytes(rawHeaders);
  if (bytes > limits.maxRequestHeaderBytes) {
    return new EdgeLimitError("headers_too_large", limits.maxRequestHeaderBytes, bytes);
  }
  return null;
}

/** Refuses a declared Content-Length above the body budget; a missing or malformed value is left to Node's framer. */
export function checkDeclaredBodySize(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  limits: EdgeGuardLimits,
): EdgeLimitError | null {
  const raw = headers["content-length"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared)) {
    return new EdgeLimitError("body_too_large", limits.maxRequestBodyBytes, Number.MAX_SAFE_INTEGER);
  }
  if (declared > limits.maxRequestBodyBytes) {
    return new EdgeLimitError("body_too_large", limits.maxRequestBodyBytes, declared);
  }
  return null;
}

/** A pass-through stream that errors with EdgeLimitError once more than `maxBytes` have been seen. */
export function createBodyLimiter(maxBytes: number): Transform {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("body limiter maxBytes must be a positive integer");
  }
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new EdgeLimitError("body_too_large", maxBytes, seen));
        return;
      }
      callback(null, chunk);
    },
  });
}

export interface GuardTimer {
  readonly fired: boolean;
  touch(): void;
  cancel(): void;
}

export interface GuardTimerOptions {
  /** `true` (the default) restarts the countdown on `touch()`; `false` keeps the first deadline. */
  readonly resetOnTouch?: boolean;
}

/** A timer the edge arms on a request or connection; the caller cancels it when the guarded state ends. */
export function createGuardTimer(
  timeoutMs: number,
  onTimeout: () => void,
  options: GuardTimerOptions = {},
): GuardTimer {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("guard timer timeoutMs must be a positive integer");
  }
  const resetOnTouch = options.resetOnTouch !== false;
  let handle: ReturnType<typeof setTimeout> | null = null;
  let fired = false;
  const arm = (): void => {
    handle = setTimeout(() => {
      handle = null;
      fired = true;
      onTimeout();
    }, timeoutMs);
    handle.unref?.();
  };
  arm();
  return {
    get fired(): boolean {
      return fired;
    },
    touch(): void {
      if (fired || !resetOnTouch) return;
      if (handle !== null) clearTimeout(handle);
      arm();
    },
    cancel(): void {
      if (handle === null) return;
      clearTimeout(handle);
      handle = null;
    },
  };
}

/** The part of a `net.Socket` the idle-connection guard touches, so a test can pass a fake. */
export interface IdleConnection {
  on(event: string, listener: () => void): unknown;
  once(event: string, listener: () => void): unknown;
  destroy(): unknown;
}

export interface EdgeLimitResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export function edgeLimitResponse(error: EdgeLimitError): EdgeLimitResponse {
  return {
    status: error.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    },
    body: JSON.stringify({ error: error.code }),
  };
}

export interface EdgeGuard {
  readonly limits: EdgeGuardLimits;
  checkHeaders(rawHeaders: readonly string[]): EdgeLimitError | null;
  checkDeclaredBody(headers: Readonly<Record<string, string | string[] | undefined>>): EdgeLimitError | null;
  bodyLimiter(): Transform;
  headerTimer(onTimeout: () => void): GuardTimer;
  idleTimer(onTimeout: () => void): GuardTimer;
  /** Closes a connection that stays idle for longer than the limit. */
  watchConnection(socket: IdleConnection): GuardTimer;
  /** Sets Node's own header and keep-alive deadlines to the guard's values. */
  applyToServer(server: { headersTimeout: number; keepAliveTimeout: number }): void;
  response(error: EdgeLimitError): EdgeLimitResponse;
}

export function createEdgeGuard(overrides: Partial<EdgeGuardLimits> = {}): EdgeGuard {
  const limits = resolveEdgeGuardLimits(overrides);
  return {
    limits,
    checkHeaders: (rawHeaders) => checkHeaderBudget(rawHeaders, limits),
    checkDeclaredBody: (headers) => checkDeclaredBodySize(headers, limits),
    bodyLimiter: () => createBodyLimiter(limits.maxRequestBodyBytes),
    headerTimer: (onTimeout) => createGuardTimer(limits.headerReadTimeoutMs, onTimeout, { resetOnTouch: false }),
    idleTimer: (onTimeout) => createGuardTimer(limits.idleConnectionTimeoutMs, onTimeout),
    watchConnection: (socket) => {
      const timer = createGuardTimer(limits.idleConnectionTimeoutMs, () => socket.destroy());
      socket.on("data", () => timer.touch());
      socket.once("close", () => timer.cancel());
      return timer;
    },
    applyToServer: (server) => {
      server.headersTimeout = limits.headerReadTimeoutMs;
      server.keepAliveTimeout = limits.idleConnectionTimeoutMs;
    },
    response: (error) => edgeLimitResponse(error),
  };
}