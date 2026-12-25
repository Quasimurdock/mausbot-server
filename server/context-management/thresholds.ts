import type { ContextNextLine, ContextThresholds } from "../../shared/context-management.ts";

export const FLOOR_HEADROOM_TOKENS = 35_000;
export const QUIET_EXTRA_TOKENS = 70_000;
export const STEER_EXTRA_TOKENS = 130_000;
export const REACTIVE_HEADROOM_TOKENS = 16_384;
export const DEFAULT_COMPACT_AT = 0.75;
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

const positive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

export interface ThresholdInput {
  tokens: number;
  window: number;
  /** Occupancy right after the last compaction; the ladder starts from here (spec FR-002 `P`). */
  lastCompactTokens?: number;
  /** `context.compactAt`: a fraction of the window, or an absolute token count. */
  compactAt?: number;
  maxOutputTokens?: number;
}

/** The six lines of the ladder (spec FR-002). `hard` applies the same 0.9-window ceiling as `compactBudget`. */
export function contextThresholds(input: ThresholdInput): ContextThresholds {
  const window = Math.max(1, Math.floor(input.window));
  const tokens = Math.max(0, Math.floor(input.tokens));
  const last = positive(input.lastCompactTokens) && input.lastCompactTokens < tokens ? input.lastCompactTokens : 0;
  const configured = positive(input.compactAt)
    ? (input.compactAt < 1 ? window * input.compactAt : input.compactAt)
    : window * DEFAULT_COMPACT_AT;
  const maxOutput = positive(input.maxOutputTokens) ? input.maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
  return {
    floor: last + FLOOR_HEADROOM_TOKENS,
    quiet: Math.floor(Math.max(window * 0.5, last + QUIET_EXTRA_TOKENS)),
    steer: Math.floor(Math.max(window * 0.65, last + STEER_EXTRA_TOKENS)),
    hard: Math.max(1, Math.floor(Math.min(configured, window * 0.9))),
    reactive: Math.max(0, window - REACTIVE_HEADROOM_TOKENS),
    overflow: Math.max(0, window - maxOutput),
  };
}

/** The nearest line above `tokens`, or null once the request is about to overflow the window. */
export function nextThreshold(tokens: number, thresholds: ContextThresholds): ContextNextLine | null {
  if (tokens < thresholds.quiet) return { line: "quiet", tokensAway: thresholds.quiet - tokens, action: "idle-compact" };
  if (tokens < thresholds.steer) return { line: "steer", tokensAway: thresholds.steer - tokens, action: "steer-hint" };
  if (tokens < thresholds.hard) return { line: "hard", tokensAway: thresholds.hard - tokens, action: "pre-turn-compact" };
  if (tokens < thresholds.reactive) return { line: "reactive", tokensAway: thresholds.reactive - tokens, action: "final-turn" };
  return null;
}

export type ThresholdTone = "quiet" | "warning" | "danger";

/** The composer control stays neutral below the steer line, warns between steer and hard, and turns danger at hard. */
export function toneForThresholds(tokens: number, thresholds: Pick<ContextThresholds, "steer" | "hard">): ThresholdTone {
  if (tokens >= thresholds.hard) return "danger";
  if (tokens >= thresholds.steer) return "warning";
  return "quiet";
}

/** Integer percentage rounded to one decimal, clamped to 0..999; null when no usable window. */
export function percentOf(tokens: number, window: number): number | null {
  if (!positive(window) || !Number.isFinite(tokens) || tokens < 0) return null;
  return Math.min(999, Math.round((tokens / window) * 1000) / 10);
}