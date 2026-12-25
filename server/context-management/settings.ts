import { z } from "zod";
import type { ContextManageSettings } from "../../shared/context-management.ts";

export type { ContextManageSettings };

/** Layered context management (2.0) settings: `config.json` -> `context.manage`. Defaults match the values the 2.0
 * runtime was rolled out with; out-of-range numbers are clamped instead of rejected here (zod rejects them on load). */
export interface ContextManageConfig {
  enabled?: boolean;
  l2?: { startFraction?: number; keepToolResults?: number; minBytes?: number };
  retry?: { shrinkOnLength?: boolean };
  remind?: { reminderTokens?: number; fallbackTokens?: number };
  pin?: { startFraction?: number; maxChars?: number };
  thrash?: { cooldownMinutes?: number };
  summaryModel?: { instanceId: string; model: string } | null;
  notesModel?: { instanceId: string; model: string } | null;
}

export const DEFAULT_CONTEXT_MANAGE: ContextManageSettings = {
  enabled: true,
  l2: { startFraction: 0.4, keepToolResults: 6, minBytes: 400 },
  retry: { shrinkOnLength: true },
  remind: { reminderTokens: 6_144, fallbackTokens: 16_384 },
  pin: { startFraction: 0.4, maxChars: 400 },
  thrash: { cooldownMinutes: 10 },
  summaryModel: null,
  notesModel: null,
};

const clamp = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function contextSettings(context: { manage?: ContextManageConfig } | null | undefined): ContextManageSettings {
  const manage = context?.manage;
  if (!manage || typeof manage !== "object") return DEFAULT_CONTEXT_MANAGE;
  return {
    enabled: manage.enabled !== false,
    l2: {
      startFraction: clamp(manage.l2?.startFraction, 0.4, 0.05, 0.95),
      keepToolResults: Math.round(clamp(manage.l2?.keepToolResults, 6, 1, 50)),
      minBytes: Math.round(clamp(manage.l2?.minBytes, 400, 0, 100_000)),
    },
    retry: { shrinkOnLength: manage.retry?.shrinkOnLength !== false },
    remind: {
      reminderTokens: Math.round(clamp(manage.remind?.reminderTokens, 6_144, 0, 10_000_000)),
      fallbackTokens: Math.round(clamp(manage.remind?.fallbackTokens, 16_384, 0, 10_000_000)),
    },
    pin: {
      startFraction: clamp(manage.pin?.startFraction, 0.4, 0, 0.95),
      maxChars: Math.round(clamp(manage.pin?.maxChars, 400, 50, 2_000)),
    },
    thrash: { cooldownMinutes: clamp(manage.thrash?.cooldownMinutes, 10, 1, 120) },
    summaryModel: modelSelectionOf(manage.summaryModel),
    notesModel: modelSelectionOf(manage.notesModel),
  };
}

/** A saved helper model only counts when both parts are named; a damaged entry reads as the default. */
function modelSelectionOf(value: unknown): { instanceId: string; model: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { instanceId?: unknown; model?: unknown };
  const instanceId = typeof record.instanceId === "string" ? record.instanceId.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  return instanceId && model ? { instanceId, model } : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Merge a `context` patch into the stored section without dropping sibling keys. `manage` and its groups merge one
 * level deeper; `summaryModel: null` clears the selection. */
export function mergeContextConfig(existing: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const base = isRecord(existing) ? existing : {};
  const merged: Record<string, unknown> = { ...base, ...patch };
  if (!Object.hasOwn(patch, "manage")) return merged;
  if (patch.manage === null || patch.manage === undefined) {
    delete merged.manage;
    return merged;
  }
  if (!isRecord(patch.manage)) return merged;
  const oldManage = isRecord(base.manage) ? base.manage : {};
  const manage: Record<string, unknown> = { ...oldManage };
  for (const [key, value] of Object.entries(patch.manage)) {
    if (value === null) { delete manage[key]; continue; }
    manage[key] = isRecord(value) && isRecord(oldManage[key]) ? { ...oldManage[key], ...value } : value;
  }
  merged.manage = manage;
  return merged;
}

/** What the driver seam needs from the server: the live settings, where the bot's conversation lives, and how to read
 * its session note. Registered once by the server so unit tests of a driver never touch a real data directory. */
export interface ContextManagementHost {
  settings(): ContextManageSettings;
  botIdOfThread(threadId: string): string | undefined;
  readSessionNote(botId: string, threadId: string): string | null;
}

let registered: ContextManagementHost | null = null;

export function setContextManagementHost(host: ContextManagementHost | null): void {
  registered = host;
}

export function contextManagementHost(): ContextManagementHost | null {
  return registered;
}
/** `config.json` -> `context.manage` as people edit it; zod rejects unknown keys and out-of-range numbers on load. */
export const manageContextSettings = {
  /** Layered context management (2.0): fold old tool results, budget reminders, session-note pin, new-window request and thrash pause. */
  manage: z.object({
    /** Off leaves turns, compaction and the panel as the stock app behaves. */
    enabled: z.boolean().optional(),
    /** Fold old tool results once the request reaches `startFraction` of the window; keep the newest `keepToolResults` (and the turn in progress). */
    l2: z.object({
      startFraction: z.number().min(0.05).max(0.95).optional(),
      keepToolResults: z.number().int().min(1).max(50).optional(),
      minBytes: z.number().int().min(0).max(100_000).optional(),
    }).strict().optional(),
    /** Spend one shrink-and-retry when a reply is cut at the output limit before giving the turn up. */
    retry: z.object({ shrinkOnLength: z.boolean().optional() }).strict().optional(),
    /** Tokens left in the window at which the model is reminded to save notes and ask for a new window. */
    remind: z.object({
      reminderTokens: z.number().int().min(0).max(10_000_000).optional(),
      fallbackTokens: z.number().int().min(0).max(10_000_000).optional(),
    }).strict().optional(),
    /** Pin `Goal` and `Next step` from the session note once the request reaches `startFraction`, cut to `maxChars`. */
    pin: z.object({
      startFraction: z.number().min(0).max(0.95).optional(),
      maxChars: z.number().int().min(50).max(2_000).optional(),
    }).strict().optional(),
    /** Minutes automatic compaction stands down after a fold that did not shrink the context. */
    thrash: z.object({ cooldownMinutes: z.number().min(1).max(120).optional() }).strict().optional(),
    /** The engine and model that write compaction summaries; null or absent follows each bot's own model. */
    summaryModel: z.object({
      instanceId: z.string().trim().min(1).max(200),
      model: z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9][\x21-\x7e]*$/),
    }).strict().nullable().optional(),
    /** The OpenAI-compatible engine and model that write the background session notes; null follows `summaryModel`. */
    notesModel: z.object({
      instanceId: z.string().trim().min(1).max(200),
      model: z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9][\x21-\x7e]*$/),
    }).strict().nullable().optional(),
  }).strict().optional(),
};