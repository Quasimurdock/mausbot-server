// One web identity's gateway configuration: the enrollment bundle the control plane injected, plus the ports the
// edge and the health server listen on. Everything is validated before the gateway dials anything, and no message
// this file produces ever contains a secret value: a bad bundle names the field, never what was in it.
import { createPublicKey } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { fromB64u, keyId, b64u } from "../e2e/credentials.ts";
import { ASYMMETRIC_JWS_ALGORITHMS, MAX_ISSUER_CHARS, MAX_TENANT_CHARS, type BrowserAuthAlgorithm } from "./browser-auth.ts";

export const GATEWAY_VERSION = "0.1.0";
export const DEFAULT_APP = `web-gateway/${GATEWAY_VERSION}`;
export const DEFAULT_COOKIE_NAME = "omb_gw";

/** Stable codes: the entrypoint exits with the code as its message prefix, and tests assert on it. */
export const CONFIG_ERROR = {
  source: "config_source",
  json: "config_json",
  field: "config_field",
  permissions: "config_permissions",
} as const;
export type ConfigErrorCode = (typeof CONFIG_ERROR)[keyof typeof CONFIG_ERROR];

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly field: string;
  constructor(code: ConfigErrorCode, field: string, detail: string) {
    super(`gateway config: ${field} ${detail}`);
    this.name = "ConfigError";
    this.code = code;
    this.field = field;
  }
}

/** The parts of `fs.Stats` the injected-config check needs; tests supply a fake on platforms without POSIX modes. */
export interface ConfigFileStat {
  isFile(): boolean;
  isSymbolicLink?(): boolean;
  readonly uid: number;
  readonly mode: number;
}

/** Overridable filesystem access for the injected bundle file. Tests inject stat/platform so POSIX rules run on Windows. */
export interface ConfigFileAccess {
  readonly platform?: string;
  readonly uid?: number | null;
  readonly stat?: (path: string) => ConfigFileStat;
  readonly readFile?: (path: string) => string;
  readonly unlink?: (path: string) => void;
}

const CONFIG_FILE_FIELD = "OMB_GATEWAY_CONFIG_FILE";

/**
 * Reads the file the controller injected. On POSIX the file must be a regular file owned by this uid with no
 * group or other permission bits (`mode & 0o077 === 0`); errors name the field, never the path or content.
 */
export function readInjectedConfigFile(path: string, access: ConfigFileAccess = {}): string {
  const stat = access.stat ?? ((target: string) => lstatSync(target));
  const platform = access.platform ?? process.platform;
  const uid = access.uid !== undefined ? access.uid : typeof process.getuid === "function" ? process.getuid() : null;
  let info: ConfigFileStat;
  try {
    info = stat(path);
  } catch {
    throw new ConfigError(CONFIG_ERROR.source, CONFIG_FILE_FIELD, "cannot be read");
  }
  if (info.isSymbolicLink?.() || !info.isFile()) {
    throw new ConfigError(CONFIG_ERROR.source, CONFIG_FILE_FIELD, "is not a regular file");
  }
  if (platform !== "win32" && uid !== null) {
    if (info.uid !== uid) {
      throw new ConfigError(CONFIG_ERROR.permissions, CONFIG_FILE_FIELD, "is not owned by the gateway user");
    }
    if ((info.mode & 0o077) !== 0) {
      throw new ConfigError(CONFIG_ERROR.permissions, CONFIG_FILE_FIELD, "is accessible by other users");
    }
  }
  try {
    return (access.readFile ?? ((target: string) => readFileSync(target, "utf8")))(path);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(CONFIG_ERROR.source, CONFIG_FILE_FIELD, "cannot be read");
  }
}

export interface GatewayEndpoint {
  readonly host: string;
  readonly port: number;
}

/** The two values the Noise handshake needs. Held apart from the rest and never enumerable, so an accidental
 * `JSON.stringify(config)` or a logger that walks the object cannot print them. */
export interface GatewaySecrets {
  readonly remoteStatic: Uint8Array;
  readonly psk: Uint8Array;
}

/** How the edge verifies browser credentials: the control plane's signing key and the claims it must match. */
export interface GatewayAuthConfig {
  readonly issuer: string | readonly string[];
  readonly publicKey: string;
  readonly tenant?: string;
  readonly cookieName: string;
  readonly clockTolerance?: number;
  readonly maxTokenAge?: number;
  readonly algorithms?: readonly BrowserAuthAlgorithm[];
}

export interface GatewayConfig {
  readonly identityId: string;
  readonly deviceId: string;
  /** `ws://host:port/v1/e2e` on Wi-Fi or Tailscale. The relay route is out of scope for v1. */
  readonly hostUrl: string;
  /** What payload1 carries as `app`; the host classifies on this prefix. At most 40 characters. */
  readonly app: string;
  readonly edge: GatewayEndpoint;
  /** `/healthz`, `/readyz` and `/metrics`; bound to loopback by default because only the sandbox and the controller ask. */
  readonly health: GatewayEndpoint;
  /** Ask the host for a WebRTC DataChannel once the session is open. Off by default. */
  readonly carrier: boolean;
  /** Browser auth for the edge. Absent in bundles from before GW-204; the edge then refuses every request. */
  readonly auth?: GatewayAuthConfig;
  readonly secrets: GatewaySecrets;
}

const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APP = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,39}$/;
// Bind addresses only: a name, an IPv4 literal, or an IPv6 literal without brackets (what listen() takes).
const HOST = /^[A-Za-z0-9.:%_-]{1,253}$/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const PEM_PUBLIC_KEY = /^-----BEGIN (?:RSA )?PUBLIC KEY-----[\s\S]+-----END (?:RSA )?PUBLIC KEY-----\s*$/;
const REMOTE_STATIC_BYTES = 65;
const PSK_BYTES = 32;
const MAX_PUBLIC_KEY_CHARS = 16_384;
const MAX_ISSUERS = 8;
const ALGORITHM_SET: ReadonlySet<string> = new Set(ASYMMETRIC_JWS_ALGORITHMS);

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function field(source: Raw, name: string): unknown {
  return source[name];
}

function text(raw: Raw, name: string, pattern: RegExp, options: { max?: number } = {}): string {
  const value = field(raw, name);
  if (typeof value !== "string" || value.length === 0) throw new ConfigError(CONFIG_ERROR.field, name, "is missing");
  if (options.max !== undefined && value.length > options.max) throw new ConfigError(CONFIG_ERROR.field, name, `is longer than ${options.max} characters`);
  if (!pattern.test(value)) throw new ConfigError(CONFIG_ERROR.field, name, "has an unsupported format");
  return value;
}

function port(raw: Raw, name: string, fallback: number, source: string): number {
  const value = field(raw, name);
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value));
  // 0 is allowed on purpose: it asks the OS for a free port, and the real one is logged at startup.
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) throw new ConfigError(CONFIG_ERROR.field, `${source}.${name}`, "is not a TCP port");
  return parsed;
}

function endpoint(raw: Raw, name: string, fallback: GatewayEndpoint): GatewayEndpoint {
  const value = field(raw, name);
  if (value === undefined || value === null) return fallback;
  if (!isObject(value)) throw new ConfigError(CONFIG_ERROR.field, name, "is not an object");
  const host = field(value, "host") === undefined ? fallback.host : text(value, "host", HOST);
  return { host, port: port(value, "port", fallback.port, name) };
}

function bytes(raw: Raw, name: string, length: number): Uint8Array {
  const value = field(raw, name);
  if (typeof value !== "string") throw new ConfigError(CONFIG_ERROR.field, name, "is missing");
  // Not length-checked before decoding: an over-long value is a format error with the same message either way.
  const decoded = value.length > length * 2 ? null : fromB64u(value);
  if (!decoded || decoded.length !== length) throw new ConfigError(CONFIG_ERROR.field, name, `is not ${length} base64url bytes`);
  return new Uint8Array(decoded);
}

function hostUrl(raw: Raw): string {
  const value = text(raw, "hostUrl", /^wss?:\/\/\S{1,2048}$/);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(CONFIG_ERROR.field, "hostUrl", "is not a URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new ConfigError(CONFIG_ERROR.field, "hostUrl", "is not a WebSocket URL");
  if (url.pathname !== "/v1/e2e") throw new ConfigError(CONFIG_ERROR.field, "hostUrl", "does not end at /v1/e2e");
  if (url.username || url.password || url.search || url.hash) throw new ConfigError(CONFIG_ERROR.field, "hostUrl", "carries credentials or parameters");
  return url.toString();
}

function authIssuer(source: Raw): string | readonly string[] {
  const value = field(source, "issuer");
  const single = typeof value === "string";
  const list = single ? [value] : Array.isArray(value) ? value : [];
  if (list.length === 0) throw new ConfigError(CONFIG_ERROR.field, "auth.issuer", "is missing");
  if (list.length > MAX_ISSUERS) throw new ConfigError(CONFIG_ERROR.field, "auth.issuer", `has more than ${MAX_ISSUERS} entries`);
  const issuers: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > MAX_ISSUER_CHARS || hasControl(entry)) {
      throw new ConfigError(CONFIG_ERROR.field, "auth.issuer", "is not a valid issuer");
    }
    if (!issuers.includes(entry)) issuers.push(entry);
  }
  return single ? issuers[0] : Object.freeze(issuers);
}

function authPublicKey(source: Raw): string {
  const value = field(source, "publicKey");
  if (typeof value !== "string" || value.length === 0) throw new ConfigError(CONFIG_ERROR.field, "auth.publicKey", "is missing");
  if (value.length > MAX_PUBLIC_KEY_CHARS) throw new ConfigError(CONFIG_ERROR.field, "auth.publicKey", "is too long");
  if (!PEM_PUBLIC_KEY.test(value)) throw new ConfigError(CONFIG_ERROR.field, "auth.publicKey", "is not a PEM public key");
  try {
    if (createPublicKey(value).type !== "public") throw new Error("not public");
  } catch {
    throw new ConfigError(CONFIG_ERROR.field, "auth.publicKey", "is not a PEM public key");
  }
  return value;
}

function authOptionalText(source: Raw, name: string, max: number): string | undefined {
  const value = field(source, name);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max || hasControl(value)) {
    throw new ConfigError(CONFIG_ERROR.field, `auth.${name}`, "is not a valid string");
  }
  return value;
}

function authOptionalNumber(source: Raw, name: string, allowed: (value: number) => boolean, detail: string): number | undefined {
  const value = field(source, name);
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim().length > 0 ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || !allowed(parsed)) throw new ConfigError(CONFIG_ERROR.field, `auth.${name}`, detail);
  return parsed;
}

function authAlgorithms(source: Raw): readonly BrowserAuthAlgorithm[] | undefined {
  const value = field(source, "algorithms");
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(CONFIG_ERROR.field, "auth.algorithms", "must be a non-empty array of asymmetric JWS algorithms");
  }
  const algorithms: BrowserAuthAlgorithm[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !ALGORITHM_SET.has(entry)) {
      throw new ConfigError(CONFIG_ERROR.field, "auth.algorithms", "contains an unsupported algorithm");
    }
    const algorithm = entry as BrowserAuthAlgorithm;
    if (!algorithms.includes(algorithm)) algorithms.push(algorithm);
  }
  return Object.freeze(algorithms);
}

function authConfig(raw: Raw): GatewayAuthConfig | undefined {
  const value = field(raw, "auth");
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new ConfigError(CONFIG_ERROR.field, "auth", "is not an object");
  const tenant = authOptionalText(value, "tenant", MAX_TENANT_CHARS);
  const cookieNameValue = field(value, "cookieName");
  let cookieName = DEFAULT_COOKIE_NAME;
  if (cookieNameValue !== undefined && cookieNameValue !== null) {
    if (typeof cookieNameValue !== "string" || !COOKIE_NAME.test(cookieNameValue)) {
      throw new ConfigError(CONFIG_ERROR.field, "auth.cookieName", "is not a valid cookie name");
    }
    cookieName = cookieNameValue;
  }
  const clockTolerance = authOptionalNumber(value, "clockTolerance", (seconds) => seconds >= 0, "is not a non-negative number of seconds");
  const maxTokenAge = authOptionalNumber(value, "maxTokenAge", (seconds) => seconds > 0, "is not a positive number of seconds");
  const algorithms = authAlgorithms(value);
  const auth: GatewayAuthConfig = {
    issuer: authIssuer(value),
    publicKey: authPublicKey(value),
    cookieName,
    ...(tenant !== undefined ? { tenant } : {}),
    ...(clockTolerance !== undefined ? { clockTolerance } : {}),
    ...(maxTokenAge !== undefined ? { maxTokenAge } : {}),
    ...(algorithms !== undefined ? { algorithms } : {}),
  };
  return auth;
}

/** Validates one enrollment bundle (or the same fields written out by hand) and returns the immutable config. */
export function parseConfig(raw: unknown): GatewayConfig {
  if (!isObject(raw)) throw new ConfigError(CONFIG_ERROR.json, "root", "is not an object");
  const version = field(raw, "v");
  if (version !== undefined && version !== 1) throw new ConfigError(CONFIG_ERROR.field, "v", "is not 1");
  const remoteStatic = bytes(raw, "remoteStatic", REMOTE_STATIC_BYTES);
  if (remoteStatic[0] !== 0x04) throw new ConfigError(CONFIG_ERROR.field, "remoteStatic", "is not an uncompressed P-256 point");
  const carrierValue = field(raw, "carrier");
  if (carrierValue !== undefined && typeof carrierValue !== "boolean") throw new ConfigError(CONFIG_ERROR.field, "carrier", "is not a boolean");
  const auth = authConfig(raw);
  const config: GatewayConfig = {
    identityId: text(raw, "identityId", IDENTITY),
    deviceId: text(raw, "deviceId", IDENTITY),
    hostUrl: hostUrl(raw),
    app: field(raw, "app") === undefined ? DEFAULT_APP : text(raw, "app", APP, { max: 40 }),
    edge: endpoint(raw, "edge", { host: "0.0.0.0", port: 8080 }),
    health: endpoint(raw, "health", { host: "127.0.0.1", port: 8090 }),
    carrier: carrierValue === true,
    ...(auth !== undefined ? { auth } : {}),
    secrets: { remoteStatic, psk: bytes(raw, "psk", PSK_BYTES) },
  };
  return freeze(config);
}

/** Non-enumerable so `{...config}` and `JSON.stringify(config)` cannot leak the two secret values. */
function freeze(config: GatewayConfig): GatewayConfig {
  Object.defineProperty(config, "secrets", {
    value: Object.freeze(config.secrets),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  if (config.auth) {
    Object.freeze(config.auth.issuer);
    if (config.auth.algorithms) Object.freeze(config.auth.algorithms);
    Object.freeze(config.auth);
  }
  return Object.freeze(config);
}

const ENV_FIELDS = {
  identityId: "OMB_GATEWAY_IDENTITY_ID",
  deviceId: "OMB_GATEWAY_DEVICE_ID",
  hostUrl: "OMB_GATEWAY_HOST_URL",
  remoteStatic: "OMB_GATEWAY_REMOTE_STATIC",
  psk: "OMB_GATEWAY_PSK",
  app: "OMB_GATEWAY_APP",
} as const;

const AUTH_ENV_FIELDS = {
  issuer: "OMB_GATEWAY_AUTH_ISSUER",
  publicKey: "OMB_GATEWAY_AUTH_PUBLIC_KEY",
  tenant: "OMB_GATEWAY_AUTH_TENANT",
  cookieName: "OMB_GATEWAY_AUTH_COOKIE_NAME",
  clockTolerance: "OMB_GATEWAY_AUTH_CLOCK_TOLERANCE",
  maxTokenAge: "OMB_GATEWAY_AUTH_MAX_TOKEN_AGE",
  algorithms: "OMB_GATEWAY_AUTH_ALGORITHMS",
} as const;

/**
 * Reads the bundle the way the sandbox hands it over: a file (`OMB_GATEWAY_CONFIG_FILE`), a JSON string
 * (`OMB_GATEWAY_CONFIG`), or individual variables. The file wins because the injection writes exactly one place.
 */
export function configFromEnv(env: Record<string, string | undefined>, readFile: (path: string) => string): unknown {
  const file = env.OMB_GATEWAY_CONFIG_FILE;
  if (file) {
    let text: string;
    try {
      text = readFile(file);
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(CONFIG_ERROR.source, CONFIG_FILE_FIELD, "cannot be read");
    }
    return parseJson(text, "file");
  }
  const inline = env.OMB_GATEWAY_CONFIG;
  if (inline) return parseJson(inline, "OMB_GATEWAY_CONFIG");
  const bundle: Raw = {};
  for (const [name, variable] of Object.entries(ENV_FIELDS)) {
    const value = env[variable];
    if (value !== undefined) bundle[name] = value;
  }
  if (Object.keys(bundle).length === 0) throw new ConfigError(CONFIG_ERROR.source, CONFIG_FILE_FIELD, "is not set");
  const edgePort = env.OMB_GATEWAY_EDGE_PORT;
  const edgeHost = env.OMB_GATEWAY_EDGE_HOST;
  if (edgePort !== undefined || edgeHost !== undefined) {
    bundle.edge = { port: edgePort, host: edgeHost };
  }
  const healthPort = env.OMB_GATEWAY_HEALTH_PORT;
  const healthHost = env.OMB_GATEWAY_HEALTH_HOST;
  if (healthPort !== undefined || healthHost !== undefined) {
    bundle.health = { port: healthPort, host: healthHost };
  }
  const carrier = env.OMB_GATEWAY_CARRIER;
  if (carrier !== undefined) {
    if (carrier !== "0" && carrier !== "1") throw new ConfigError(CONFIG_ERROR.field, "OMB_GATEWAY_CARRIER", "is not 0 or 1");
    bundle.carrier = carrier === "1";
  }
  const auth: Raw = {};
  for (const [name, variable] of Object.entries(AUTH_ENV_FIELDS)) {
    const value = env[variable];
    if (value === undefined) continue;
    auth[name] = name === "algorithms" ? value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0) : value;
  }
  if (Object.keys(auth).length > 0) bundle.auth = auth;
  return bundle;
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ConfigError(CONFIG_ERROR.json, source, "is not JSON");
  }
}

/** What a log line or `/metrics` may repeat: no psk, and the transport key only as its public keyId. */
export interface ConfigSummary {
  identityId: string;
  deviceId: string;
  host: string;
  app: string;
  carrier: boolean;
  /** `SHA256(T.pub)[0:16]` in base64url: identifies the host the bundle was issued for without revealing the key. */
  hostKeyId: string;
}

export function summarize(config: GatewayConfig): ConfigSummary {
  const url = new URL(config.hostUrl);
  return {
    identityId: config.identityId,
    deviceId: config.deviceId,
    host: `${url.protocol}//${url.host}${url.pathname}`,
    app: config.app,
    carrier: config.carrier,
    hostKeyId: b64u(keyId(config.secrets.remoteStatic)),
  };
}
