// One web identity's gateway configuration: the enrollment bundle the control plane injected, plus the ports the
// edge and the health server listen on. Everything is validated before the gateway dials anything, and no message
// this file produces ever contains a secret value: a bad bundle names the field, never what was in it.
import { fromB64u, keyId, b64u } from "../e2e/credentials.ts";

export const GATEWAY_VERSION = "0.1.0";
export const DEFAULT_APP = `web-gateway/${GATEWAY_VERSION}`;

/** Stable codes: the entrypoint exits with the code as its message prefix, and tests assert on it. */
export const CONFIG_ERROR = {
  source: "config_source",
  json: "config_json",
  field: "config_field",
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
  readonly secrets: GatewaySecrets;
}

const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APP = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,39}$/;
// Bind addresses only: a name, an IPv4 literal, or an IPv6 literal without brackets (what listen() takes).
const HOST = /^[A-Za-z0-9.:%_-]{1,253}$/;
const REMOTE_STATIC_BYTES = 65;
const PSK_BYTES = 32;

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/** Validates one enrollment bundle (or the same fields written out by hand) and returns the immutable config. */
export function parseConfig(raw: unknown): GatewayConfig {
  if (!isObject(raw)) throw new ConfigError(CONFIG_ERROR.json, "root", "is not an object");
  const version = field(raw, "v");
  if (version !== undefined && version !== 1) throw new ConfigError(CONFIG_ERROR.field, "v", "is not 1");
  const remoteStatic = bytes(raw, "remoteStatic", REMOTE_STATIC_BYTES);
  if (remoteStatic[0] !== 0x04) throw new ConfigError(CONFIG_ERROR.field, "remoteStatic", "is not an uncompressed P-256 point");
  const carrierValue = field(raw, "carrier");
  if (carrierValue !== undefined && typeof carrierValue !== "boolean") throw new ConfigError(CONFIG_ERROR.field, "carrier", "is not a boolean");
  const config: GatewayConfig = {
    identityId: text(raw, "identityId", IDENTITY),
    deviceId: text(raw, "deviceId", IDENTITY),
    hostUrl: hostUrl(raw),
    app: field(raw, "app") === undefined ? DEFAULT_APP : text(raw, "app", APP, { max: 40 }),
    edge: endpoint(raw, "edge", { host: "0.0.0.0", port: 8080 }),
    health: endpoint(raw, "health", { host: "127.0.0.1", port: 8090 }),
    carrier: carrierValue === true,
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
    } catch {
      throw new ConfigError(CONFIG_ERROR.source, "OMB_GATEWAY_CONFIG_FILE", "cannot be read");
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
  if (Object.keys(bundle).length === 0) throw new ConfigError(CONFIG_ERROR.source, "OMB_GATEWAY_CONFIG_FILE", "is not set");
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
