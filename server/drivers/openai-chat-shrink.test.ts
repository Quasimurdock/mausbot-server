import { afterEach, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { DEFAULT_CONTEXT_MANAGE, setContextManagementHost } from "../context-management/settings.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

afterEach(() => {
  setContextManagementHost(null);
  vi.unstubAllGlobals();
});

const sse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
const finish = (finishReason: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`;
const text = (value: string, finishReason: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: value } }] })}\n\n` + finish(finishReason);
const reasoned = (reasoning: string, content: string, finishReason: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: reasoning } }] })}\n\n`
  + `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n` + finish(finishReason);

it("shrinks the replayed request once the length-continuation budget is spent, then answers", async () => {
  setContextManagementHost({ settings: () => DEFAULT_CONTEXT_MANAGE, botIdOfThread: () => undefined, readSessionNote: () => null });
  let requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
    if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
    requests += 1;
    if (requests === 1) return sse(reasoned("weighing the options", "First answer.", "stop"));
    if (requests <= 10) return sse(text("", "length"));
    return sse(text("Done.", "stop"));
  }));
  const instance = await OpenAICompatDriver.create({
    instanceId: "minimax", displayName: "MiniMax", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
    environment: { MINIMAX_API_KEY: "secret" },
  });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  const turnDone = (count: number) => vi.waitFor(() => {
    if (events.filter((event) => event.type === "turn.completed").length < count) throw new Error("turn still running");
  });
  await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
  await turnDone(1);
  await instance.adapter.sendTurn({ threadId: "thread", text: "go on", transcript: [{ role: "user", text: "hi" }, { role: "assistant", text: "First answer." }] });
  await turnDone(2);
  await instance.dispose();

  expect(requests).toBe(11);
  expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ reason: "context_full" });
  expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  const bodies = vi.mocked(fetch).mock.calls
    .filter(([url]) => String(url).endsWith("/chat/completions"))
    .map(([, init]) => JSON.parse(String(init?.body)) as { messages: Array<{ reasoning_content?: string }> });
  expect(bodies.length).toBe(11);
  expect(bodies[1]!.messages.some((message) => message.reasoning_content !== undefined)).toBe(true);
  expect(bodies.at(-1)!.messages.some((message) => message.reasoning_content !== undefined)).toBe(false);
}, 30_000);
