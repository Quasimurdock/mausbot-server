/** What the composer's context panel shows for one conversation. Computed on the server so the panel never guesses a
 * threshold or a window size (spec FR-063). */
export type ContextLineName = "quiet" | "steer" | "hard" | "reactive";
export type ContextLineAction = "idle-compact" | "steer-hint" | "pre-turn-compact" | "final-turn";

/** The six lines of the layered ladder, in tokens (spec FR-002). */
export interface ContextThresholds {
  floor: number;
  quiet: number;
  steer: number;
  hard: number;
  reactive: number;
  overflow: number;
}

export interface ContextNextLine {
  line: ContextLineName;
  tokensAway: number;
  action: ContextLineAction;
}

/** Tool results the last request folded out and what that saved (from the fold pass in the driver). */
export interface ContextFoldStats {
  folded: number;
  bytesSaved: number;
  tokensSaved: number;
}

/** The two sections a session note pins into the turn, plus when the note was last written. */
export interface ContextMemoryBrief {
  updatedAt: number;
  stale: boolean;
  goal: string;
  nextStep: string;
  /** The model that wrote the note (frontmatter `model:`), for the note's reader. */
  model?: string;
  /** The whole session note (markdown), for the panel's read-only view. */
  full?: string;
}

/** `config.json` -> `context.manage`, resolved with defaults. */
export interface ContextManageSettings {
  enabled: boolean;
  l2: { startFraction: number; keepToolResults: number; minBytes: number };
  retry: { shrinkOnLength: boolean };
  remind: { reminderTokens: number; fallbackTokens: number };
  pin: { startFraction: number; maxChars: number };
  thrash: { cooldownMinutes: number };
  /** Where compaction summaries are written; null follows the bot's own model. */
  summaryModel: { instanceId: string; model: string } | null;
  /** Where the background session notes (maintain.mjs) are written; null follows `summaryModel`. */
  notesModel: { instanceId: string; model: string } | null;
}

export interface ContextWindowState {
  /** 1-based window number: windows recorded + 1. */
  number: number;
  count: number;
}

export interface ContextNewRequest {
  requested: true;
  reason: string;
}

export interface ContextThrashState {
  cooling: boolean;
  until?: number;
}

export interface ContextCompactionSummary {
  tokensBefore: number;
  by: "person" | "harness" | "new_context";
  at: number;
}

export interface ContextManagementStatus {
  tokens: number;
  window: number;
  /** False when `window` is the default rather than a value known for this model. */
  windowKnown: boolean;
  percent: number | null;
  /** True when `tokens` is a byte estimate rather than the engine's own reading. */
  estimated: boolean;
  thresholds: ContextThresholds;
  next: ContextNextLine | null;
  belowFloor: boolean;
  fold: ContextFoldStats | null;
  windowState: ContextWindowState;
  sessionMemory: ContextMemoryBrief | null;
  newContext: ContextNewRequest | null;
  thrash: ContextThrashState | null;
  compaction: ContextCompactionSummary | null;
  providerCompacts: boolean;
}