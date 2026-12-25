import { afterEach, describe, expect, it } from "vitest";
import { clearFoldMemory, estimateTokens, lastFold } from "./fold.ts";
import { PIN_PREFIX, prepareTurnMessages, shrinkBeforeGivingUp, type PrepareOptions } from "./prepare.ts";
import { DEFAULT_CONTEXT_MANAGE, contextSettings, setContextManagementHost, type ContextManageSettings, type ContextManagementHost } from "./settings.ts";

interface TestMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  reasoning_content?: string;
}

const settings: ContextManageSettings = DEFAULT_CONTEXT_MANAGE;

function hostWith(note: string | null): ContextManagementHost {
  return {
    settings: () => settings,
    botIdOfThread: (id) => (id === "thread-1" ? "bot-1" : undefined),
    readSessionNote: () => note,
  };
}

const user = (chars: number): TestMessage[] => [{ role: "user", content: "q".repeat(chars) }];
const textOf = (message: TestMessage | undefined): string => (typeof message?.content === "string" ? message.content : "");

function tools(rounds: number, bytes = 2000): TestMessage[] {
  const out: TestMessage[] = [];
  for (let index = 1; index <= rounds; index++) {
    out.push({ role: "user", content: `question ${index}` });
    out.push({ role: "assistant", content: "", tool_call_id: undefined });
    out.push({ role: "tool", tool_call_id: `call_${index}`, content: `${"x".repeat(bytes)}-${index}` });
  }
  return out;
}

const note = "---\nwindow: 1\nupdated: 2026-12-24T05:00:00.000Z\n---\n\n# Goal\nKeep the report short\n\n# Next step\nSend it\n";

afterEach(() => {
  setContextManagementHost(null);
  clearFoldMemory();
});

describe("prepareTurnMessages", () => {
  it("leaves the request alone when context management is off or has no host", () => {
    const messages = user(100);
    expect(prepareTurnMessages(messages, { window: 100_000, host: null })).toBe(messages);
    expect(prepareTurnMessages(messages, { window: 100_000, host: null, settings: { ...settings, enabled: false } })).toBe(messages);
    expect(prepareTurnMessages(messages, { window: 0, host: hostWith(note), settings })).toBe(messages);
  });

  it("warns hard when the window is nearly exhausted", () => {
    const messages = user(800);
    const estimate = estimateTokens(messages);
    const window = estimate + 16_384 + 1_000;
    const out = prepareTurnMessages(messages, { window, maxOutputTokens: 16_384, host: null, settings });
    expect(textOf(out[0])).toContain("[context-budget] Your context window is nearly exhausted: only about 1000 tokens remain.");
    expect(textOf(out[0])).toContain("call `new_context` to continue in a fresh context window.");
  });

  it("warns softly when the remaining budget falls under the fallback line", () => {
    const messages = user(800);
    const estimate = estimateTokens(messages);
    const window = estimate + 16_384 + 10_000;
    const out = prepareTurnMessages(messages, { window, maxOutputTokens: 16_384, host: null, settings });
    expect(textOf(out[0])).toContain("[context-budget] Only about 10000 tokens remain in this context window.");
    expect(textOf(out[0])).not.toContain("nearly exhausted");
  });

  it("adds the steer hint between the steer and hard lines, once", () => {
    const messages = user(816_000);
    const estimate = estimateTokens(messages);
    const window = Math.ceil(estimate / 0.68);
    const out = prepareTurnMessages(messages, { window, maxOutputTokens: 16_384, host: null, settings });
    const percent = Math.round((estimate / window) * 100);
    const content = textOf(out[0]);
    expect(content).toContain(`[context-budget] Context is at ${percent}% of its window (steer line). Save notes now; call \`new_context\` at the next safe point.`);
    expect(content.split("[context-budget]")).toHaveLength(2);
  });

  it("pins Goal and Next step from the session note once the request reaches the pin line", () => {
    const messages = user(300_000);
    const window = estimateTokens(messages) * 2;
    const options: PrepareOptions = { window, threadId: "thread-1", host: hostWith(note), settings };
    const out = prepareTurnMessages(messages, options);
    expect(textOf(out[0])).toContain(`${PIN_PREFIX}Goal: Keep the report short | Next step: Send it`);
    expect(textOf(out[0])).not.toContain("[context-budget]");
  });

  it("cuts the pin to maxChars", () => {
    const bigNote = `# Goal\n${"g".repeat(600)}\n\n# Next step\n${"n".repeat(600)}\n`;
    const messages = user(300_000);
    const window = estimateTokens(messages) * 2;
    const out = prepareTurnMessages(messages, { window, threadId: "thread-1", host: hostWith(bigNote), settings });
    const content = textOf(out[0]);
    const at = content.indexOf(PIN_PREFIX);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(content.slice(at + PIN_PREFIX.length)).toHaveLength(400);
  });

  it("does not pin below the pin line, without a thread, or without a note", () => {
    const below = user(20_000);
    const belowWindow = Math.ceil(estimateTokens(below) / 0.2);
    expect(textOf(prepareTurnMessages(below, { window: belowWindow, threadId: "thread-1", host: hostWith(note), settings })[0])).not.toContain(PIN_PREFIX);

    const messages = user(300_000);
    const window = estimateTokens(messages) * 2;
    expect(textOf(prepareTurnMessages(messages, { window, host: hostWith(note), settings })[0])).not.toContain(PIN_PREFIX);
    expect(textOf(prepareTurnMessages(messages, { window, threadId: "thread-1", host: hostWith(null), settings })[0])).not.toContain(PIN_PREFIX);
    expect(textOf(prepareTurnMessages(messages, { window, threadId: "thread-unknown", host: hostWith(note), settings })[0])).not.toContain(PIN_PREFIX);
  });

  it("adds a system note when the conversation has no user message", () => {
    const messages: TestMessage[] = [{ role: "system", content: "you are helpful" }];
    const window = estimateTokens(messages) + 16_384 + 100;
    const out = prepareTurnMessages(messages, { window, host: null, settings });
    expect(out).toHaveLength(2);
    expect(out[1]!.role).toBe("system");
    expect(textOf(out[1])).toMatch(/^\[context-budget\] /);
  });

  it("appends the note as a text part when the user content is an array", () => {
    const messages: TestMessage[] = [{ role: "user", content: [{ type: "text", text: "look at this" }] }];
    const window = estimateTokens(messages) + 16_384 + 100;
    const out = prepareTurnMessages(messages, { window, host: null, settings });
    const parts = out[0]!.content as { type: string; text: string }[];
    expect(Array.isArray(parts)).toBe(true);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toEqual({ type: "text", text: expect.stringContaining("[context-budget]") });
    expect((messages[0]!.content as unknown[]).length).toBe(1);
  });

  it("folds old tool results in the same pass and remembers the fold for the panel", () => {
    const messages = tools(12);
    const window = estimateTokens(messages) * 2;
    const out = prepareTurnMessages(messages, { window, threadId: "thread-1", host: null, settings });
    expect(out.filter((message) => message.role === "tool" && textOf(message).startsWith("[tool result elided"))).toHaveLength(6);
    expect(lastFold("thread-1")).toMatchObject({ folded: 6 });
  });

  it("reads the live settings from the registered host", () => {
    const messages = user(800);
    const estimate = estimateTokens(messages);
    const window = estimate + 16_384 + 1_000;
    setContextManagementHost(hostWith(note));
    expect(textOf(prepareTurnMessages(messages, { window, maxOutputTokens: 16_384 }).at(0))).toContain("nearly exhausted");
    setContextManagementHost({ ...hostWith(note), settings: () => contextSettings({ manage: { enabled: false } }) });
    expect(prepareTurnMessages(messages, { window, maxOutputTokens: 16_384 })).toBe(messages);
  });
});

describe("shrinkBeforeGivingUp", () => {
  const messages: TestMessage[] = [{ role: "user", content: "hi" }, { role: "assistant", content: "ok", reasoning_content: "thinking" }];

  it("returns null when no host is registered", () => {
    expect(shrinkBeforeGivingUp(messages)).toBeNull();
  });

  it("shrinks once when the retry shrink is on", () => {
    setContextManagementHost(hostWith(null));
    const result = shrinkBeforeGivingUp(messages);
    expect(result?.changed).toBe(true);
    expect(result?.messages[1]!.reasoning_content).toBeUndefined();
  });

  it("returns null when context management or the retry shrink is off", () => {
    setContextManagementHost({ ...hostWith(null), settings: () => ({ ...settings, enabled: false }) });
    expect(shrinkBeforeGivingUp(messages)).toBeNull();
    setContextManagementHost({ ...hostWith(null), settings: () => ({ ...settings, retry: { shrinkOnLength: false } }) });
    expect(shrinkBeforeGivingUp(messages)).toBeNull();
  });
});
