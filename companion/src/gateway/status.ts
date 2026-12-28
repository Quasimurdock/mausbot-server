// What the gateway may say about itself: a state the edge renders, a readiness answer, and Prometheus metrics.
// Nothing here carries a secret, and an identity appears only as a short irreversible label.
import { sha256 } from "../e2e/credentials.ts";
import type { GatewayConfig } from "./config.ts";

export type PhoneState = "idle" | "connecting" | "open" | "backoff" | "stopped";
export type CarrierPhase = "ws" | "negotiating" | "switching" | "dc" | "failed";

export interface GatewayStatus {
  readonly state: PhoneState;
  /** The generation that produced this state; a newer one means the old callbacks are stale. */
  readonly generation: number;
  /** Failed attempts since the session was last open for 30 seconds. */
  readonly attempt: number;
  readonly carrier: CarrierPhase;
  /** The close code of the last ended session, or null when none has ended. */
  readonly lastCloseCode: number | null;
  readonly openedAt: number | null;
  readonly reconnects: number;
  readonly streams: number;
  readonly since: number;
  /** A stable code for the last connect failure (`SessionClosed`, `NoiseError`, `dial_failed`); never its message. */
  readonly lastFailure: string | null;
}

export function initialStatus(now: number): GatewayStatus {
  return {
    state: "idle",
    generation: 0,
    attempt: 0,
    carrier: "ws",
    lastCloseCode: null,
    openedAt: null,
    reconnects: 0,
    streams: 0,
    since: now,
    lastFailure: null,
  };
}

/** 8 hex characters of SHA-256: enough to tell two identities apart in logs, not enough to name one. */
export const shortLabel = (identityId: string): string => sha256(`omb-gw id v1 ${identityId}`).toString("hex").slice(0, 8);

const escape = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** GW-606 counters supplied by `GatewayMetrics`, already reduced to the label-safe numbers /metrics may show. */
export interface GatewayMetricCounters {
  /** 1 when this identity's sandbox is not ready (session not open), 0 when it is. */
  readonly notReady?: number;
  /** How many sandboxes the controller knows of that are not ready right now. */
  readonly sandboxesNotReady?: number;
  readonly restarts?: number;
  readonly reconnects?: number;
  readonly leaseSwitches?: number;
  readonly alerts?: Readonly<Record<string, number>>;
}

export interface MetricsInput {
  readonly config: GatewayConfig;
  readonly status: GatewayStatus;
  readonly now: number;
  /** When the current session opened, for the age gauge. */
  readonly sessionAgeMs: number;
  readonly restartCount: number;
  /** GW-606 counters; omitted fields fall back to the status and restart count above. */
  readonly counters?: GatewayMetricCounters;
}

const ALERT_REASONS = ["not_ready_too_long"] as const;

/** Prometheus text format. Labels are the short identity label and the app, both bounded and printable. */
export function renderMetrics(input: MetricsInput): string {
  const id = shortLabel(input.config.identityId);
  const app = escape(input.config.app);
  const state = input.status.state;
  const carrier = input.status.carrier;
  const counters = input.counters ?? {};
  const notReady = counters.notReady ?? (state === "open" ? 0 : 1);
  const sandboxesNotReady = counters.sandboxesNotReady ?? notReady;
  const reconnects = counters.reconnects ?? input.status.reconnects;
  const restarts = counters.restarts ?? input.restartCount;
  const leaseSwitches = counters.leaseSwitches ?? 0;
  const alertCounts = new Map<string, number>();
  for (const reason of ALERT_REASONS) alertCounts.set(reason, 0);
  for (const [reason, count] of Object.entries(counters.alerts ?? {})) {
    if (typeof count === "number" && Number.isFinite(count)) alertCounts.set(reason, count);
  }
  const lines = [
    "# HELP omb_gateway_session_up 1 when the host session is open.",
    "# TYPE omb_gateway_session_up gauge",
    `omb_gateway_session_up{identity="${id}",app="${app}"} ${state === "open" ? 1 : 0}`,
    "# HELP omb_gateway_not_ready 1 when this identity's sandbox is not ready.",
    "# TYPE omb_gateway_not_ready gauge",
    `omb_gateway_not_ready{identity="${id}"} ${notReady}`,
    "# HELP omb_gateway_sandboxes_not_ready Sandboxes the controller knows of that are not ready.",
    "# TYPE omb_gateway_sandboxes_not_ready gauge",
    `omb_gateway_sandboxes_not_ready ${sandboxesNotReady}`,
    "# HELP omb_gateway_state_info Current state as a labelled 1.",
    "# TYPE omb_gateway_state_info gauge",
    `omb_gateway_state_info{identity="${id}",state="${state}",carrier="${carrier}"} 1`,
    "# HELP omb_gateway_reconnects_total Sessions opened after the first one.",
    "# TYPE omb_gateway_reconnects_total counter",
    `omb_gateway_reconnects_total{identity="${id}"} ${reconnects}`,
    "# HELP omb_gateway_attempt_failures How many consecutive attempts have failed.",
    "# TYPE omb_gateway_attempt_failures gauge",
    `omb_gateway_attempt_failures{identity="${id}"} ${input.status.attempt}`,
    "# HELP omb_gateway_session_age_seconds Seconds since the current session opened.",
    "# TYPE omb_gateway_session_age_seconds gauge",
    `omb_gateway_session_age_seconds{identity="${id}"} ${(input.sessionAgeMs / 1000).toFixed(3)}`,
    "# HELP omb_gateway_streams Active yamux streams from browsers.",
    "# TYPE omb_gateway_streams gauge",
    `omb_gateway_streams{identity="${id}"} ${input.status.streams}`,
    "# HELP omb_gateway_close_code Last close code, 0 when no session has ended.",
    "# TYPE omb_gateway_close_code gauge",
    `omb_gateway_close_code{identity="${id}"} ${input.status.lastCloseCode ?? 0}`,
    "# HELP omb_gateway_restarts_total Sandbox or process restarts the controller counted for this identity.",
    "# TYPE omb_gateway_restarts_total counter",
    `omb_gateway_restarts_total{identity="${id}"} ${restarts}`,
    "# HELP omb_gateway_lease_switches_total Lease acquisitions that moved an identity to a different owner host.",
    "# TYPE omb_gateway_lease_switches_total counter",
    `omb_gateway_lease_switches_total{identity="${id}"} ${leaseSwitches}`,
    "# HELP omb_gateway_alerts_total Alert conditions that fired for this identity.",
    "# TYPE omb_gateway_alerts_total counter",
    ...[...alertCounts.keys()]
      .sort()
      .map(
        (reason) =>
          `omb_gateway_alerts_total{identity="${id}",reason="${escape(reason)}"} ${alertCounts.get(reason) ?? 0}`,
      ),
    "",
  ];
  return lines.join("\n");
}

/** The retired codes mean "do not retry": the host removed this device, or the gateway was asked to stop. */
export const retired = (status: GatewayStatus): boolean => status.state === "stopped";
