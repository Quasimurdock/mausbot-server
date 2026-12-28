// GW-606: the gateway's observability surface — structured logs, counters and alert signals.
//
// Identity reference chosen for every log line, metric label and audit row: `shortLabel(identityId)` from status.ts,
// the first 8 hex characters of SHA-256("omb-gw id v1 " + identityId). It is deterministic, distinct per identity
// and irreversible: the raw identityId, deviceId and device name never appear. Log fields are passed through a
// redactor that drops secret-shaped keys, secret-shaped values and any value containing a known secret, so a leak
// is caught by the logger rather than by convention.
import { b64u } from "../e2e/credentials.ts";
import type { GatewayConfig } from "./config.ts";
import {
  shortLabel,
  type CarrierPhase,
  type GatewayMetricCounters,
  type GatewayStatus,
  type PhoneState,
} from "./status.ts";

export type Log = (event: string, fields?: Record<string, unknown>) => void;

export const REDACTED = "[redacted]";

/** The only identity reference the gateway logs, metrics and audit rows may carry. */
export const identityLabel = (identityId: string): string => shortLabel(identityId);

const EVENT_NAME = /^[a-z][a-z0-9_]{0,79}$/;
const SECRET_KEY = /psk|secret|token|cookie|authorization|bearer|password|passwd|credential|jwt|api[_-]?key/i;
const RAW_IDENTITY_KEY = /^(?:identityId|identity_id|deviceId|device_id)$/;
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /omb_[A-Za-z0-9_-]+/,
  /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43,}(?:$|[^A-Za-z0-9_-])/,
  /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+\S+/i,
];

export interface RedactionOptions {
  /** Values that must not survive in any form: raw ids, psk, transport keys, device tokens. */
  readonly needles?: readonly string[];
}

const secretForms = (secret: Uint8Array | string): string[] =>
  typeof secret === "string"
    ? [secret]
    : [b64u(secret), Buffer.from(secret).toString("hex")];

function isSecretText(text: string, needles: readonly string[]): boolean {
  for (const needle of needles) {
    if (needle.length >= 3 && text.includes(needle)) return true;
  }
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}

function redactValue(value: unknown, needles: readonly string[]): unknown {
  if (typeof value === "string") return isSecretText(value, needles) ? REDACTED : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, needles)).filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (RAW_IDENTITY_KEY.test(key) || SECRET_KEY.test(key)) continue;
      const redacted = redactValue(item, needles);
      if (redacted !== undefined) out[key] = redacted;
    }
    return out;
  }
  return undefined;
}

export interface RedactedEvent {
  readonly event: string;
  readonly fields: Record<string, unknown>;
}

/** Applies the GW-606 redaction to one structured event; never throws, whatever it is handed. */
export function redactLogEvent(
  event: string,
  fields: Record<string, unknown> | undefined,
  options: RedactionOptions = {},
): RedactedEvent {
  const safeEvent = EVENT_NAME.test(event) ? event : "invalid_event";
  const needles = options.needles ?? [];
  const safeFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (key === "event" || key === "t") continue;
    if (RAW_IDENTITY_KEY.test(key) || SECRET_KEY.test(key)) continue;
    const redacted = redactValue(value, needles);
    if (redacted !== undefined) safeFields[key] = redacted;
  }
  return { event: safeEvent, fields: safeFields };
}

/** One JSON line per event, redacted by shape even when no config is in hand. */
export const jsonLog: Log = (event, fields = {}) => {
  const safe = redactLogEvent(event, fields);
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event: safe.event, ...safe.fields })}\n`);
};

export interface GatewayLogOptions {
  readonly identityId: string;
  readonly deviceId?: string;
  readonly cookieName?: string;
  /** Secret bytes or text that must never reach the sink (psk, transport static key). */
  readonly secrets?: readonly (Uint8Array | string)[];
}

/** Wraps a sink so every event passes through redaction with this gateway's known secrets as needles. */
export function createGatewayLog(sink: Log, options: GatewayLogOptions): Log {
  const needles = [
    options.identityId,
    ...(options.deviceId ? [options.deviceId] : []),
    ...(options.cookieName ? [options.cookieName] : []),
    ...(options.secrets ?? []).flatMap(secretForms),
  ].filter((needle) => needle.length >= 3);
  return (event, fields) => {
    const safe = redactLogEvent(event, fields, { needles });
    sink(safe.event, safe.fields);
  };
}

/** The gateway process's log wrapper: redacts its own identity, device, cookie name, psk and transport key. */
export function gatewayLogFor(config: GatewayConfig, sink: Log): Log {
  return createGatewayLog(sink, {
    identityId: config.identityId,
    deviceId: config.deviceId,
    ...(config.auth ? { cookieName: config.auth.cookieName } : {}),
    secrets: [config.secrets.psk, config.secrets.remoteStatic],
  });
}

interface IdentityMetrics {
  observed: boolean;
  notReady: boolean;
  reconnects: number;
  restarts: number;
  leaseSwitches: number;
  readonly alerts: Map<string, number>;
}

/** Fleet-safe in-memory counters for /metrics; every key is kept raw here and labelled only by its short label. */
export class GatewayMetrics {
  readonly #identities = new Map<string, IdentityMetrics>();

  #entry(identityId: string): IdentityMetrics {
    let entry = this.#identities.get(identityId);
    if (!entry) {
      entry = { observed: false, notReady: false, reconnects: 0, restarts: 0, leaseSwitches: 0, alerts: new Map() };
      this.#identities.set(identityId, entry);
    }
    return entry;
  }

  /** Records the latest runtime status: the not-ready gauge, the reconnect high-water mark and readiness. */
  observeStatus(identityId: string, status: GatewayStatus): void {
    const entry = this.#entry(identityId);
    entry.observed = true;
    entry.notReady = status.state !== "open";
    entry.reconnects = Math.max(entry.reconnects, status.reconnects);
  }

  recordRestart(identityId: string, count = 1): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.#entry(identityId).restarts += Math.trunc(count);
  }

  recordLeaseSwitch(identityId: string): void {
    this.#entry(identityId).leaseSwitches += 1;
  }

  recordAlert(identityId: string, reason: string): void {
    const entry = this.#entry(identityId);
    entry.alerts.set(reason, (entry.alerts.get(reason) ?? 0) + 1);
  }

  /** How many observed sandboxes are not ready right now. */
  notReadySandboxes(): number {
    let count = 0;
    for (const entry of this.#identities.values()) {
      if (entry.observed && entry.notReady) count += 1;
    }
    return count;
  }

  /** The counters to render for one identity. An unobserved identity yields no per-identity overrides. */
  snapshot(identityId: string): GatewayMetricCounters {
    const entry = this.#identities.get(identityId);
    const alerts: Record<string, number> = {};
    if (entry) for (const [reason, count] of entry.alerts) alerts[reason] = count;
    return {
      ...(entry?.observed ? { notReady: entry.notReady ? 1 : 0 } : {}),
      ...(entry ? { restarts: entry.restarts, reconnects: entry.reconnects } : {}),
      leaseSwitches: entry?.leaseSwitches ?? 0,
      ...(this.#identities.size > 0 ? { sandboxesNotReady: this.notReadySandboxes() } : {}),
      alerts,
    };
  }
}

export const NOT_READY_ALERT = "not_ready_too_long";
export const DEFAULT_NOT_READY_BUDGET_MS = 60_000;

export interface AlertSignal {
  readonly alert: typeof NOT_READY_ALERT;
  readonly level: "warn";
  readonly at: number;
  readonly identity: string;
  readonly state: PhoneState;
  readonly carrier: CarrierPhase;
  readonly close: number | null;
  readonly attempt: number;
  readonly notReadyMs: number;
  readonly budgetMs: number;
}

export interface GatewayAlertsOptions {
  readonly identityId: string;
  readonly clock: () => number;
  readonly budgetMs?: number;
  readonly log?: Log;
  readonly metrics?: GatewayMetrics;
}

/**
 * Testable alert signal: a structured `gateway_not_ready_too_long` warning (level `warn`) plus the
 * `omb_gateway_alerts_total` counter, emitted once per not-ready episode when the budget is crossed.
 */
export class GatewayAlerts {
  readonly #identityId: string;
  readonly #clock: () => number;
  readonly #budgetMs: number;
  readonly #log: Log | undefined;
  readonly #metrics: GatewayMetrics | undefined;
  #since: number | null = null;
  #fired = false;

  constructor(options: GatewayAlertsOptions) {
    this.#identityId = options.identityId;
    this.#clock = options.clock;
    this.#budgetMs = options.budgetMs ?? DEFAULT_NOT_READY_BUDGET_MS;
    this.#log = options.log;
    this.#metrics = options.metrics;
  }

  /** Observe a status transition or poll; returns the warning when the budget is first crossed. */
  observe(status: GatewayStatus): AlertSignal | null {
    if (status.state === "open") {
      this.#since = null;
      this.#fired = false;
      return null;
    }
    const now = this.#clock();
    if (this.#since === null) this.#since = now;
    if (this.#fired) return null;
    const notReadyMs = Math.max(0, now - this.#since);
    if (notReadyMs < this.#budgetMs) return null;
    this.#fired = true;
    const signal: AlertSignal = {
      alert: NOT_READY_ALERT,
      level: "warn",
      at: now,
      identity: identityLabel(this.#identityId),
      state: status.state,
      carrier: status.carrier,
      close: status.lastCloseCode,
      attempt: status.attempt,
      notReadyMs,
      budgetMs: this.#budgetMs,
    };
    this.#metrics?.recordAlert(this.#identityId, NOT_READY_ALERT);
    this.#log?.("gateway_not_ready_too_long", { ...signal });
    return signal;
  }
}
