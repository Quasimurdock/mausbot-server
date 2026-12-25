import { afterEach, describe, expect, it } from "vitest";
import { ELIDED_MARK, clearFoldMemory, elidedText, estimateTokens, keepToolIndices, lastFold, microcompact, rememberFold, shrinkForRetry, textOf } from "./fold.ts";

interface TestMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id: string; function: { name: string } }[];
  tool_call_id?: string;
  reasoning_content?: string;
}

function conversation(rounds: number, bytes = 2000): TestMessage[] {
  const out: TestMessage[] = [];
  for (let index = 1; index <= rounds; index++) {
    out.push({ role: "user", content: `question ${index}` });
    out.push({ role: "assistant", content: "", tool_calls: [{ id: `call_${index}`, function: { name: index % 2 ? "shell" : "read_file" } }] });
    out.push({ role: "tool", tool_call_id: `call_${index}`, content: `${"x".repeat(bytes)}-${index}` });
  }
  return out;
}

const toolIds = (messages: readonly TestMessage[]) => messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
const windowAt = (messages: readonly TestMessage[], ratio: number) => Math.round(estimateTokens(messages) / ratio);
const foldedIds = (messages: readonly TestMessage[]) => messages.filter((message) => message.role === "tool" && textOf(message.content).startsWith(ELIDED_MARK)).map((message) => message.tool_call_id);

afterEach(() => clearFoldMemory());

describe("microcompact", () => {
  it("leaves the request alone below the start fraction of the window", () => {
    const messages = conversation(8);
    const result = microcompact(messages, { window: windowAt(messages, 0.3), startFraction: 0.4, keepToolResults: 6, minBytes: 400 });
    expect(result.folded).toBe(0);
    expect(result.bytesSaved).toBe(0);
    expect(result.messages).toEqual(messages);
  });

  it("folds the oldest tool results at 40% of the window, keeping the newest six", () => {
    const messages = conversation(12);
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 6, minBytes: 400 });
    expect(result.folded).toBe(6);
    expect(result.bytesSaved).toBeGreaterThan(0);
    expect(foldedIds(result.messages)).toEqual(["call_1", "call_2", "call_3", "call_4", "call_5", "call_6"]);
    expect(toolIds(result.messages)).toHaveLength(12);
  });

  it("keeps fewer results as the window fills", () => {
    const messages = conversation(12);
    const at65 = microcompact(messages, { window: windowAt(messages, 0.7), startFraction: 0.4, keepToolResults: 6, minBytes: 400 });
    expect(at65.folded).toBe(9);
    expect(foldedIds(at65.messages)).toContain("call_9");
    expect(foldedIds(at65.messages)).not.toContain("call_10");
    const at80 = microcompact(messages, { window: windowAt(messages, 0.85), startFraction: 0.4, keepToolResults: 6, minBytes: 400 });
    expect(at80.folded).toBe(11);
    expect(foldedIds(at80.messages)).not.toContain("call_12");
  });

  it("keeps the turn in progress whole even when it is older than the newest results", () => {
    const messages = conversation(4);
    messages.push({ role: "user", content: "next task" }, { role: "assistant", content: "", tool_calls: [{ id: "call_now", function: { name: "shell" } }] }, { role: "tool", tool_call_id: "call_now", content: "z".repeat(6000) });
    expect([...keepToolIndices(messages, 1)]).toContain(messages.length - 1);
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 1, minBytes: 400 });
    expect(foldedIds(result.messages)).not.toContain("call_now");
    expect(foldedIds(result.messages)).toContain("call_1");
  });

  it("skips results no larger than minBytes", () => {
    const messages = conversation(10, 2000);
    messages[2]!.content = "tiny";
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 3, minBytes: 400 });
    expect(foldedIds(result.messages)).not.toContain("call_1");
    expect(foldedIds(result.messages)).toContain("call_2");
  });

  it("writes a deterministic placeholder naming the tool and size", () => {
    const messages = conversation(8);
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 2, minBytes: 400 });
    const first = result.messages.find((message) => message.tool_call_id === "call_1")!;
    expect(first.content).toBe(`[tool result elided · tool=shell · ${2002}B · ref item=call_1]`);
    expect(result.messages.find((message) => message.tool_call_id === "call_2")!.content).toBe(`[tool result elided · tool=read_file · ${2002}B · ref item=call_2]`);
  });

  it("falls back to the generic tool name when no call matches", () => {
    const messages: TestMessage[] = [
      { role: "user", content: "go" },
      { role: "tool", tool_call_id: "orphan", content: "q".repeat(5000) },
      { role: "user", content: "more" },
      { role: "tool", tool_call_id: "newest", content: "r".repeat(5000) },
    ];
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 1, minBytes: 400 });
    expect(result.messages[1]!.content).toBe(`[tool result elided · tool=tool · 5000B · ref item=orphan]`);
  });

  it("never mutates its input", () => {
    const messages = conversation(10);
    const before = JSON.stringify(messages);
    const result = microcompact(messages, { window: windowAt(messages, 0.5), startFraction: 0.4, keepToolResults: 3, minBytes: 400 });
    expect(JSON.stringify(messages)).toBe(before);
    expect(result.messages).not.toBe(messages);
  });

  it("does nothing without a usable window or any tool result", () => {
    const messages = conversation(3);
    expect(microcompact(messages, { window: 0, startFraction: 0.4, keepToolResults: 1, minBytes: 0 }).folded).toBe(0);
    const plain: TestMessage[] = [{ role: "user", content: "hi" }];
    expect(microcompact(plain, { window: 1, startFraction: 0.4, keepToolResults: 1, minBytes: 0 }).folded).toBe(0);
  });

  it("builds the same placeholder for the same call id and size", () => {
    expect(elidedText("shell", 1234, "call_a")).toBe(elidedText("shell", 1234, "call_a"));
    expect(elidedText("shell", 1234, "call_a")).not.toBe(elidedText("shell", 1234, "call_b"));
  });
});

describe("shrinkForRetry", () => {
  it("elides old tool results and drops the reasoning echo, keeping the newest two results", () => {
    const messages = conversation(6);
    messages[1] = { ...messages[1]!, reasoning_content: "thinking about it" };
    const result = shrinkForRetry(messages, { keepToolResults: 2, minBytes: 120 });
    expect(result.changed).toBe(true);
    expect(foldedIds(result.messages)).toEqual(["call_1", "call_2", "call_3", "call_4"]);
    expect(foldedIds(result.messages)).not.toContain("call_5");
    expect(result.messages[1]!.reasoning_content).toBeUndefined();
    expect(messages[1]!.reasoning_content).toBe("thinking about it");
  });

  it("reports no change when there is nothing to remove", () => {
    const messages: TestMessage[] = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }];
    const result = shrinkForRetry(messages);
    expect(result.changed).toBe(false);
    expect(result.messages).toEqual(messages);
  });
});

describe("fold memory", () => {
  it("remembers what the last request folded for the panel", () => {
    rememberFold("thread-a", { folded: 4, bytesSaved: 1600 });
    expect(lastFold("thread-a")).toEqual({ folded: 4, bytesSaved: 1600, tokensSaved: 400 });
    expect(lastFold("thread-b")).toBeNull();
    rememberFold("thread-a", { folded: 0, bytesSaved: 0 });
    expect(lastFold("thread-a")).toBeNull();
  });
});
