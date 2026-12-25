import type { ContextBreakdown } from "../../shared/context-breakdown.ts";
import type { ContextCompactionSummary, ContextFoldStats, ContextManagementStatus } from "../../shared/context-management.ts";
import { contextWindowFor, knownContextWindow } from "../context-budget.ts";
import type { ModelCatalog } from "../contracts.ts";
import { estimateTokens, lastFold } from "./fold.ts";
import { memoryBrief, pendingNewContext, readSessionMemory, readWindows, thrashUntil } from "./session-memory.ts";
import { contextSettings, type ContextManageSettings } from "./settings.ts";
import { contextThresholds, nextThreshold, percentOf } from "./thresholds.ts";

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** The slice of a stored message the panel reads: only compaction records and their timestamp. */
export interface StatusMessage {
  kind?: string;
  at?: number;
  createdAt?: number;
  compaction?: { tokensBefore?: number; by?: string; fresh?: boolean };
}

export interface ManagementStatusInput {
  botId: string;
  threadId: string;
  model: string | undefined;
  catalog?: ModelCatalog;
  task?: { contextFloor?: number; usage?: { context?: { tokens?: number; window?: number } } } | null;
  messages: readonly StatusMessage[];
  /** `lastContextReading(...)` for the current engine and model, when there is one. */
  reading?: { tokens?: number; window?: number } | null;
  settings?: ContextManageSettings;
  /** `context.compactAt`: fraction of the window or absolute tokens. */
  compactAt?: number;
  maxOutputTokens?: number;
  dataDir: string;
  breakdown?: ContextBreakdown | null;
  fold?: ContextFoldStats | null;
  providerCompacts?: boolean;
  /** Testing only: whether the active path accepts a fresh start and so hides a reading from before a compaction. */
  rewound?: boolean;
  now?: number;
}

function lastRecord(messages: readonly StatusMessage[]): ({ tokensBefore?: number; by?: string; createdAt: number } | null) {
  const record = messages.findLast((message) => message.kind === "compaction" && message.compaction && message.compaction.fresh !== true);
  if (!record?.compaction) return null;
  return { tokensBefore: record.compaction.tokensBefore, by: record.compaction.by, createdAt: record.at ?? record.createdAt ?? 0 };
}

/** Assemble the single reading the composer panel renders; the panel never guesses a threshold or a window itself. */
export function managementStatus(input: ManagementStatusInput): ContextManagementStatus {
  const now = input.now ?? Date.now();
  const settings = input.settings ?? contextSettings(undefined);
  const reading = input.rewound ? null : input.reading;
  const readingTokens = positive(reading?.tokens) ? reading.tokens : undefined;
  const reportedWindow = positive(reading?.window) ? reading.window : undefined;
  const known = knownContextWindow(input.model, input.catalog) ?? reportedWindow;
  const window = contextWindowFor(input.model, input.catalog, reportedWindow);
  const windowKnown = known !== undefined;
  const tokens = readingTokens ?? estimateTokens(input.messages);
  const estimated = readingTokens === undefined;
  const record = lastRecord(input.messages);
  const lastCompact = positive(input.task?.contextFloor) ? input.task.contextFloor : positive(record?.tokensBefore) ? record.tokensBefore : undefined;
  const thresholds = contextThresholds({ tokens, window, lastCompactTokens: lastCompact, compactAt: input.compactAt, maxOutputTokens: input.maxOutputTokens });
  const windows = readWindows(input.botId, input.threadId, input.dataDir);
  const note = readSessionMemory(input.botId, input.threadId, input.dataDir);
  const pending = pendingNewContext(input.botId, input.threadId, input.dataDir);
  const until = thrashUntil(input.threadId, input.dataDir, now);
  const compaction: ContextCompactionSummary | null = record && record.tokensBefore !== undefined
    ? { tokensBefore: record.tokensBefore, by: (record.by as ContextCompactionSummary["by"]) ?? "harness", at: record.createdAt }
    : null;
  return {
    tokens,
    window,
    windowKnown,
    percent: windowKnown ? percentOf(tokens, window) : null,
    estimated,
    thresholds,
    next: nextThreshold(tokens, thresholds),
    belowFloor: tokens < thresholds.floor,
    fold: input.fold ?? lastFold(input.threadId),
    windowState: { number: windows.length + 1, count: windows.length },
    sessionMemory: note ? { ...memoryBrief(note, settings.pin.maxChars, now), full: note } : null,
    newContext: pending ? { requested: true, reason: pending.reason } : null,
    thrash: until !== null ? { cooling: true, until } : null,
    compaction,
    providerCompacts: input.providerCompacts ?? input.breakdown?.autoCompact === true,
  };
}