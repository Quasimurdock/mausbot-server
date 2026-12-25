import { estimateTokens, microcompact, rememberFold, shrinkForRetry, textOf, type FoldableMessage } from "./fold.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, contextThresholds } from "./thresholds.ts";
import { contextManagementHost, type ContextManageSettings, type ContextManagementHost } from "./settings.ts";
import { memoryBrief } from "./session-memory.ts";

const positive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

export const EXHAUSTED_REMINDER = "Your context window is nearly exhausted: only about {remaining} tokens remain. Before starting a new context window, save concise progress notes with the `notes` tool (goal, decisions, progress, learnings, next steps, and the id of every user request still being solved), then call `new_context` to continue in a fresh context window. Do not start new work.";
export const LOW_REMINDER = "Only about {remaining} tokens remain in this context window. Finish the current step, then save notes with the `notes` tool and call `new_context` at a safe point to continue in a fresh window.";
export const STEER_HINT = "Context is at {percent}% of its window (steer line). Save notes now; call `new_context` at the next safe point.";
export const PIN_PREFIX = "[session-memory pin · from the background note-taker] ";

export interface PrepareOptions {
  window: number;
  model?: string;
  threadId?: string;
  maxOutputTokens?: number;
  /** Explicit settings (tests); otherwise the registered host's, and with no host the turn is left alone. */
  settings?: ContextManageSettings;
  host?: ContextManagementHost | null;
}

/** Append text to the last user message the way a system note would read there; a conversation with no user message
 * gets one system message instead. */
function appendNote<T extends FoldableMessage>(messages: readonly T[], note: string): T[] {
  const out = [...messages];
  for (let index = out.length - 1; index >= 0; index--) {
    const message = out[index]!;
    if (message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") {
      out[index] = { ...message, content: content + note };
    } else if (Array.isArray(content)) {
      out[index] = { ...message, content: [...content, { type: "text", text: note }] };
    } else {
      const base = textOf(content);
      out[index] = { ...message, content: base + note };
    }
    return out;
  }
  out.push({ role: "system", content: note.trim() } as T);
  return out;
}

/** Before a turn is sent: budget reminders or a steer line, the session-note pin, then the old-tool-result fold.
 * Pure on its input; returns the array the driver should send. */
export function prepareTurnMessages<T extends FoldableMessage>(messages: readonly T[], options: PrepareOptions): T[] {
  const host = options.host === undefined ? contextManagementHost() : options.host;
  const settings = options.settings ?? host?.settings();
  if (!settings || settings.enabled === false) return messages as T[];
  const window = options.window;
  if (!(window > 0) || !Array.isArray(messages) || messages.length === 0) return messages as T[];

  const estimate = estimateTokens(messages);
  const maxOutput = positive(options.maxOutputTokens) ? options.maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
  const remaining = window - estimate - maxOutput;
  const parts: string[] = [];

  if (remaining <= settings.remind.reminderTokens) {
    parts.push(`\n\n[context-budget] ${EXHAUSTED_REMINDER.replace("{remaining}", String(Math.max(0, remaining)))}`);
  } else if (remaining <= settings.remind.fallbackTokens) {
    parts.push(`\n\n[context-budget] ${LOW_REMINDER.replace("{remaining}", String(remaining))}`);
  }

  const thresholds = contextThresholds({ tokens: estimate, window });
  if (parts.length === 0 && estimate >= thresholds.steer && estimate < thresholds.hard) {
    parts.push(`\n\n[context-budget] ${STEER_HINT.replace("{percent}", String(Math.round((estimate / window) * 100)))}`);
  }

  if (options.threadId && host && estimate >= window * settings.pin.startFraction) {
    const botId = host.botIdOfThread(options.threadId);
    const note = botId ? host.readSessionNote(botId, options.threadId) : null;
    if (note) {
      const brief = memoryBrief(note, settings.pin.maxChars);
      const line = `Goal: ${brief.goal} | Next step: ${brief.nextStep}`.replace(/\s+/g, " ").trim().slice(0, settings.pin.maxChars);
      if (line) parts.push(`\n\n${PIN_PREFIX}${line}`);
    }
  }

  let prepared: T[] = parts.length ? appendNote(messages, parts.join("")) : (messages as T[]);
  const folded = microcompact(prepared, {
    window,
    startFraction: settings.l2.startFraction,
    keepToolResults: settings.l2.keepToolResults,
    minBytes: settings.l2.minBytes,
  });
  if (options.threadId) rememberFold(options.threadId, folded);
  return folded.messages;
}
/** One shrink-and-retry before a reply cut at the output limit is given up on; null when context management is off for
 * this server or the shrink would change nothing. */
export function shrinkBeforeGivingUp<T extends FoldableMessage>(messages: readonly T[]): { messages: T[]; changed: boolean } | null {
  const host = contextManagementHost();
  if (!host) return null;
  const settings = host.settings();
  if (settings.enabled === false || settings.retry.shrinkOnLength === false) return null;
  return shrinkForRetry(messages);
}