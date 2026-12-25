import type { ContextFoldStats } from "../../shared/context-management.ts";

/** Just enough of a chat message for the fold passes; the driver's `OpenAIChatMessage` satisfies it. */
export interface FoldableMessage {
  role: string;
  content?: unknown;
  tool_calls?: readonly { id?: string; function?: { name?: string } }[];
  tool_call_id?: string;
  reasoning_content?: string;
}

export const ELIDED_MARK = "[tool result elided · tool=";
export const RETRY_KEEP_TOOL_RESULTS = 2;
export const RETRY_MIN_FOLD_BYTES = 120;

export interface MicrocompactOptions {
  window: number;
  startFraction: number;
  keepToolResults: number;
  minBytes: number;
}

export interface FoldResult<T> {
  messages: T[];
  folded: number;
  bytesSaved: number;
}

export interface ShrinkResult<T> {
  messages: T[];
  changed: boolean;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

/** Rough token count used everywhere a real reading is not at hand: bytes of the JSON request over four. */
export function estimateTokens(messages: readonly unknown[]): number {
  try {
    return Math.ceil(Buffer.byteLength(JSON.stringify(messages), "utf8") / 4);
  } catch {
    return 0;
  }
}

export function toolNameMap(messages: readonly FoldableMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (call?.id) names.set(call.id, call.function?.name || "tool");
    }
  }
  return names;
}

/** Tool result indices that stay as they are: the newest `keepCount` results and every result after the newest user
 * message (the turn in progress). */
export function keepToolIndices(messages: readonly FoldableMessage[], keepCount: number): Set<number> {
  const keep = new Set<number>();
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") { lastUser = index; break; }
  }
  const tools: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]?.role === "tool") tools.push(index);
  }
  for (const index of tools.slice(-Math.max(1, keepCount))) keep.add(index);
  for (const index of tools) if (index > lastUser) keep.add(index);
  return keep;
}

export function elidedText(name: string, bytes: number, toolCallId: string): string {
  return `${ELIDED_MARK}${name} · ${bytes}B · ref item=${toolCallId}]`;
}

/** Fold old tool results to one-line placeholders once the request reaches `startFraction` of the window. Never
 * mutates its input; the placeholder depends only on the call id and size, so a prompt cache stays warm between turns. */
export function microcompact<T extends FoldableMessage>(messages: readonly T[], options: MicrocompactOptions): FoldResult<T> {
  if (!Array.isArray(messages) || messages.length === 0 || !(options.window > 0)) {
    return { messages: [...messages], folded: 0, bytesSaved: 0 };
  }
  const estimate = estimateTokens(messages);
  if (estimate < options.window * options.startFraction) return { messages: [...messages], folded: 0, bytesSaved: 0 };
  const ratio = estimate / options.window;
  let keepCount = Math.max(1, Math.floor(options.keepToolResults));
  if (ratio >= 0.65) keepCount = Math.min(keepCount, 3);
  if (ratio >= 0.80) keepCount = 1;
  const names = toolNameMap(messages);
  const keep = keepToolIndices(messages, keepCount);
  let folded = 0;
  let bytesSaved = 0;
  const out = messages.map((message, index) => {
    if (message.role !== "tool" || keep.has(index)) return message;
    const bytes = Buffer.byteLength(textOf(message.content), "utf8");
    if (bytes <= options.minBytes) return message;
    const placeholder = elidedText(names.get(message.tool_call_id ?? "") ?? "tool", bytes, message.tool_call_id ?? "");
    folded += 1;
    bytesSaved += Math.max(0, bytes - Buffer.byteLength(placeholder, "utf8"));
    return { ...message, content: placeholder } as T;
  });
  return folded ? { messages: out, folded, bytesSaved } : { messages: [...messages], folded: 0, bytesSaved: 0 };
}

/** Last-resort shrink before a length-cut reply is given up on: elide old tool results and drop the reasoning echo. */
export function shrinkForRetry<T extends FoldableMessage>(
  messages: readonly T[],
  options: { keepToolResults?: number; minBytes?: number } = {},
): ShrinkResult<T> {
  if (!Array.isArray(messages) || messages.length === 0) return { messages: [...messages], changed: false };
  const names = toolNameMap(messages);
  const keep = keepToolIndices(messages, options.keepToolResults ?? RETRY_KEEP_TOOL_RESULTS);
  const minBytes = options.minBytes ?? RETRY_MIN_FOLD_BYTES;
  let changed = false;
  const out = messages.map((message, index) => {
    if (message.role === "tool" && !keep.has(index)) {
      const bytes = Buffer.byteLength(textOf(message.content), "utf8");
      if (bytes > minBytes) {
        changed = true;
        return { ...message, content: elidedText(names.get(message.tool_call_id ?? "") ?? "tool", bytes, message.tool_call_id ?? "") } as T;
      }
    }
    if (message.reasoning_content !== undefined) {
      changed = true;
      const copy = { ...message };
      delete copy.reasoning_content;
      return copy as T;
    }
    return message;
  });
  return { messages: changed ? out : [...messages], changed };
}

const foldMemory = new Map<string, { folded: number; bytesSaved: number; at: number }>();

/** Record what the last request of a thread folded, for the context panel to read back. */
export function rememberFold(threadId: string, stats: { folded: number; bytesSaved: number }): void {
  if (!threadId) return;
  if (stats.folded <= 0) { foldMemory.delete(threadId); return; }
  foldMemory.set(threadId, { folded: stats.folded, bytesSaved: stats.bytesSaved, at: Date.now() });
}

export function lastFold(threadId: string): ContextFoldStats | null {
  const hit = foldMemory.get(threadId);
  if (!hit || hit.folded <= 0) return null;
  return { folded: hit.folded, bytesSaved: hit.bytesSaved, tokensSaved: Math.round(hit.bytesSaved / 4) };
}

export function clearFoldMemory(): void {
  foldMemory.clear();
}