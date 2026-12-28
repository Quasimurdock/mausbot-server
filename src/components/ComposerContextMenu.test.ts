// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextReading, contextRows, readingFromManagement, roomContextReadings, thresholdScales, toneForThresholds } from "@/lib/context-usage";
import { ADVANCED_MODE_KEY } from "@/lib/interface-mode";
import { BotEditorStore, type Bot, type Group, type Message, type TaskUsage, type useStore } from "@/state/store";
import type { ContextBreakdown } from "../../shared/context-breakdown";
import type { ContextManagementStatus } from "../../shared/context-management";
import { ComposerContextMenu } from "./ComposerContextMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const store = { state: {}, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null) } as unknown as ReturnType<typeof useStore>;
const line = (id: string, role: Message["role"], kind: Message["kind"] = "text", more: Partial<Message> = {}): Message => ({ id, role, kind, at: 1, text: id, ...more });
const chat = (context: NonNullable<TaskUsage["context"]>, more: Partial<Bot> = {}): Bot => ({
  id: "b1", name: "Pepper", threadId: "t1", busy: false,
  messages: [line("m1", "user"), line("m2", "bot")],
  tasks: [{ threadId: "t1", usage: { input: 0, output: 0, costUsd: null, turns: 1, context } }],
  ...more,
}) as unknown as Bot;

let host: HTMLDivElement;
let root: Root;
let fetched: ReturnType<typeof vi.fn>;
let breakdown: ContextBreakdown | null;
let management: ContextManagementStatus | null;

const render = (props: Parameters<typeof ComposerContextMenu>[0]) => act(async () => {
  root.render(createElement(BotEditorStore, { value: store, children: createElement(ComposerContextMenu, props) }));
});
const trigger = () => host.querySelector<HTMLButtonElement>("[data-composer-context] > button")!;
const panel = () => host.querySelector<HTMLElement>("[data-context-panel]");
const press = (element: HTMLElement) => act(async () => { element.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const withoutHints = (node: HTMLElement) => {
  const clone = node.cloneNode(true) as HTMLElement;
  for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return clone.textContent ?? "";
};
const words = () => withoutHints(panel()!).replace(/\s+/g, " ");
const requests = () => fetched.mock.calls.map(([url, init]) => [String(url).replace(/^.*(?=\/api\/)/, ""), JSON.parse(String((init as RequestInit).body))]);
const advancedMode = () => localStorage.setItem(ADVANCED_MODE_KEY, "1");
const posted = () => requests().filter(([path]) => !path.endsWith("/context"));
const counted: ContextBreakdown = {
  tokens: 136_000, window: 200_000,
  categories: [
    { id: "system_prompt", kind: "used", tokens: 8_000 }, { id: "system_tools", kind: "used", tokens: 10_000 },
    { id: "mcp_tools", kind: "used", tokens: 6_000 }, { id: "memory_files", kind: "used", tokens: 2_000 },
    { id: "skills", kind: "used", tokens: 3_000 }, { id: "custom_agents", kind: "used", tokens: 1_000 },
    { id: "something_new", kind: "used", tokens: 6_000 }, { id: "messages", kind: "used", tokens: 100_000 },
    { id: "autocompact_buffer", kind: "buffer", tokens: 24_000 }, { id: "free_space", kind: "free", tokens: 40_000 },
  ],
  messages: { toolCalls: 12_000, toolResults: 24_000, attachments: 4_000, assistant: 40_000, user: 20_000 },
  autoCompact: true, autoCompactAt: 176_000,
};

const managed = (more: Partial<ContextManagementStatus> = {}): ContextManagementStatus => ({
  tokens: 136_000, window: 200_000, windowKnown: true, percent: 68, estimated: false,
  thresholds: { floor: 35_000, quiet: 100_000, steer: 130_000, hard: 150_000, reactive: 183_616, overflow: 183_616 },
  next: { line: "hard", tokensAway: 14_000, action: "pre-turn-compact" },
  belowFloor: false,
  fold: { folded: 14, bytesSaved: 152_800, tokensSaved: 38_200 },
  windowState: { number: 2, count: 1 },
  sessionMemory: { updatedAt: Date.now() - 120_000, stale: false, goal: "Ship pagination", nextStep: "Add the test", full: "# Goal\nShip pagination" },
  newContext: null, thrash: null, compaction: null, providerCompacts: false,
  ...more,
});
beforeEach(() => {
  breakdown = null;
  management = null;
  fetched = vi.fn(async (url: unknown) => new Response(String(url).endsWith("/context") ? JSON.stringify({ threadId: "t1", breakdown, management }) : "{}", { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetched);
  localStorage.setItem(ADVANCED_MODE_KEY, "0");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("the composer's context button", () => {
  it("names how full the chat is and opens a panel with the share used and both actions", async () => {
    breakdown = counted;
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context 68%");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
    await press(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(words()).toBe("Context68% usedCompact contextStart fresh");
    expect(panel()!.querySelector("[data-context-meter]")!.getAttribute("data-context-meter")).toBe("68");
    expect([...panel()!.querySelectorAll("button")].map((button) => [withoutHints(button).trim(), button.disabled]))
      .toEqual([["Compact context", false], ["Start fresh", false]]);
    expect(requests()).toEqual([["/api/bots/b1/context", { threadId: "t1" }]]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(panel()).toBeNull();
  });

  it("is one gauge before and after the first reading: the needle rests like the plain icon, then points at the level", async () => {
    const needle = () => trigger().querySelector("[data-context-gauge] path:last-child")!.getAttribute("transform");
    await render({ bot: chat({ tokens: 0, window: 0 }) });
    expect(needle()).toBe("rotate(45 12 14)");
    await render({ bot: chat({ tokens: 100_000, window: 200_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context 50%");
    expect(needle()).toBe("rotate(0 12 14)");
    expect(trigger().querySelector("circle"), "no ring that reads as a spinner").toBeNull();
  });

  it("draws no button when it is hidden, and still opens for /context", async () => {
    const handle = { current: null as { open(): void } | null };
    await render({ bot: chat({ tokens: 12_000, window: 200_000 } as never), hidden: true, handle });
    expect(host.querySelector("[data-composer-context] > button")).toBeNull();
    await act(async () => handle.current!.open());
    expect(panel()).not.toBeNull();
  });

  it("names the Start fresh chord on its menu row", async () => {
    const win = globalThis.window as unknown as { ogb?: { platform?: string } };
    win.ogb = { platform: "win32" };
    try {
      await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
      await press(trigger());
      const row = panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!;
      expect(row.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+K Control+Shift+K");
      expect(row.querySelector("kbd")!.textContent).toBe("Ctrl Shift K");
    } finally {
      delete win.ogb;
    }
  });

  it("compacts through the chat's own route and stays open; starting fresh closes it", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!);
    expect(posted()).toEqual([["/api/bots/b1/compact", { threadId: "t1" }]]);
    expect(panel()).not.toBeNull();
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!);
    expect(posted().at(-1)).toEqual(["/api/bots/b1/start-fresh", { threadId: "t1" }]);
    expect(panel()).toBeNull();
  });

  it("offers neither action while the bot works, and no stale reading once the chat was summarized", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { busy: true }) });
    await press(trigger());
    expect([...panel()!.querySelectorAll("button")].map((button) => button.disabled)).toEqual([true, true]);
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { messages: [line("m1", "user"), line("m2", "bot"), line("m3", "bot", "compaction")] }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!.disabled).toBe(true);
    expect(panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!.disabled).toBe(false);
  });

  it("offers neither action while a thread switch is pending", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { switchingTo: "t2" }) });
    await press(trigger());
    expect([...panel()!.querySelectorAll("button")].map((button) => button.disabled)).toEqual([true, true]);
  });

  it("takes the focus when it opens, on no action yet, and gives it back to the button on Escape", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    trigger().focus();
    await press(trigger());
    expect(document.activeElement).toBe(panel());
    expect(panel()!.tabIndex).toBe(-1);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("shows tokens alone in Simple mode when the window is unknown, and a room bot by name alone", async () => {
    await render({ bot: chat({ tokens: 170_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    await press(trigger());
    expect(words()).toBe("Context170k tokensCompact contextStart fresh");
    expect(panel()!.querySelector("[data-context-scale]")).toBeNull();
    await press(trigger());
    await render({ group: { id: "g1", memberContext: { s: { tokens: 170_000 } } } as unknown as Group, members: [{ id: "s", name: "Scout" }] as Bot[] });
    await press(trigger());
    expect(words()).toBe("Context of each bot in this roomScoutCompact context");
    expect(requests()).toEqual([["/api/bots/b1/context", { threadId: "t1" }]]);
  });

  it("in Advanced mode adds the tokens and asks the engine what fills the context when the panel opens", async () => {
    advancedMode();
    breakdown = counted;
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(requests()).toEqual([]);
    await press(trigger());
    expect(requests()).toEqual([["/api/bots/b1/context", { threadId: "t1" }]]);
    expect(words()).toContain("68% used136k of 200k tokens");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] > div")].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]))
      .toEqual([
        ["System prompt", "8k · 4%"], ["Memory files", "2k · 1%"], ["Tools", "16k · 8%"], ["Skills and subagents", "4k · 2%"],
        ["Tool calls and results", "36k · 18%"], ["Messages", "64k · 32%"], ["Other", "6k · 3%"],
        ["Reserved for compacting", "24k · 12%"], ["Free space", "40k · 20%"],
      ]);
    expect(words()).toContain("The provider compacts this conversation automatically.");
  });

  it("takes the total from the engine's count when it differs from the last turn's reading", async () => {
    advancedMode();
    breakdown = {
      tokens: 6_000, window: 200_000,
      categories: [
        { id: "system_prompt", kind: "used", tokens: 1_900 }, { id: "messages", kind: "used", tokens: 4_100 },
        { id: "free_space", kind: "free", tokens: 194_000 },
      ],
    };
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b3" });
    await render({ bot });
    expect(trigger().getAttribute("aria-label")).toBe("Context 0%");
    await press(trigger());
    expect(words()).toContain("3% used");
    expect(words()).toContain("6k of 200k tokens");
    expect(words()).not.toContain("0% used");
    expect(panel()!.querySelector("[data-context-meter]")!.getAttribute("data-context-meter")).toBe("3");
    expect(trigger().getAttribute("aria-label")).toBe("Context 3%");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] dd")].map((cell) => cell.textContent)).toEqual(["1.9k · 1%", "4.1k · 2.1%", "194k · 97%"]);

    await press(trigger());
    fetched.mockImplementation(() => new Promise<Response>(() => {}));
    await render({ bot: { ...bot, messages: [...bot.messages!, line("m3", "bot", "compaction")] } as Bot });
    await press(trigger());
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();

    await press(trigger());
    await render({ bot: { ...bot, threadId: "t2", tasks: [{ threadId: "t2", usage: { input: 0, output: 0, costUsd: null, turns: 1, context: { tokens: 50_000, window: 200_000 } } }] } as unknown as Bot });
    await press(trigger());
    expect(words()).toContain("25% used");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
  });

  it("shows no count after the chat was summarized, even when the engine still answers, until a new turn ends", async () => {
    advancedMode();
    const before: ContextBreakdown = {
      tokens: 6_000, window: 200_000,
      categories: [{ id: "system_prompt", kind: "used", tokens: 1_900 }, { id: "messages", kind: "used", tokens: 4_100 }, { id: "free_space", kind: "free", tokens: 194_000 }],
    };
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b4" });
    const unread = () => {
      expect(words()).not.toContain("6k");
      expect(panel()!.querySelector("[data-context-meter]")?.getAttribute("data-context-meter") ?? "").not.toBe("3");
      expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    };
    breakdown = before;
    await render({ bot });
    await press(trigger());
    expect(words()).toContain("6k of 200k tokens");

    const summarized = [...bot.messages!, line("m3", "bot", "compaction")];
    await render({ bot: { ...bot, messages: summarized } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(words()).toContain("No reading yet");
    unread();
    await press(trigger());
    await press(trigger());
    expect(words()).toContain("No reading yet");
    unread();

    const asked = [...summarized, line("m4", "user"), line("m5", "bot")];
    await render({ bot: { ...bot, busy: true, messages: asked } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    unread();

    breakdown = { tokens: 18_000, window: 200_000, categories: [{ id: "messages", kind: "used", tokens: 18_000 }, { id: "free_space", kind: "free", tokens: 182_000 }] };
    await render({ bot: { ...bot, messages: asked } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(words()).toContain("9% used");
    expect(words()).toContain("18k of 200k tokens");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] dd")].map((cell) => cell.textContent)).toEqual(["18k · 9%", "182k · 91%"]);
  });

  it("drops the count and asks again when another branch of the conversation is picked", async () => {
    advancedMode();
    const bot = chat({ tokens: 12, window: 200_000 }, {
      id: "b5", activeLeafId: "m2",
      messages: [line("m1", "user"), line("m2", "bot", "text", { parentId: "m1" }), line("m2b", "bot", "text", { parentId: "m1" })],
    });
    const asked = () => requests().filter(([path]) => path.endsWith("/context")).length;
    breakdown = { tokens: 6_000, window: 200_000, categories: [{ id: "messages", kind: "used", tokens: 6_000 }, { id: "free_space", kind: "free", tokens: 194_000 }] };
    await render({ bot });
    await press(trigger());
    expect(words()).toContain("6k of 200k tokens");
    expect(asked()).toBe(1);

    breakdown = null;
    await render({ bot: { ...bot, activeLeafId: "m2b" } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked()).toBe(2);
    expect(words()).not.toContain("6k");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
  });

  it("keeps the total alone when the engine has no count, and the last count on screen while a new one loads", async () => {
    advancedMode();
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { id: "b2" }) });
    await press(trigger());
    expect(words()).toContain("68% used");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(words()).not.toContain("The provider compacts");
    await press(trigger());

    breakdown = counted;
    await press(trigger());
    expect(panel()!.querySelector("[data-context-breakdown]")).not.toBeNull();
    await press(trigger());
    fetched.mockImplementation(() => new Promise<Response>(() => {}));
    await press(trigger());
    expect(panel()!.querySelectorAll("[data-context-breakdown] > div")).toHaveLength(9);

    await press(trigger());
    fetched.mockImplementation(async () => { throw new Error("offline"); });
    await press(trigger());
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(words()).toContain("68% used");
    expect(store.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("keeps the newest count when an older request answers last, also for a panel mounted afterwards", async () => {
    advancedMode();
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b5" });
    const waiting: Array<(response: Response) => void> = [];
    fetched.mockImplementation(() => new Promise<Response>((resolve) => waiting.push(resolve)));
    const answer = (tokens: number) => new Response(JSON.stringify({ threadId: "t1", breakdown: { tokens, window: 200_000, categories: [{ id: "messages", kind: "used", tokens }] } }), { status: 200, headers: { "content-type": "application/json" } });
    await render({ bot });
    await press(trigger());
    await render({ bot: { ...bot, busy: true } as Bot });
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[1](answer(18_000)); });
    expect(words()).toContain("18k of 200k tokens");
    await act(async () => { waiting[0](answer(6_000)); });
    expect(words()).toContain("18k of 200k tokens");

    act(() => root.unmount());
    root = createRoot(host);
    await render({ bot: { ...bot, busy: true } as Bot });
    await press(trigger());
    expect(waiting).toHaveLength(3);
    expect(words()).toContain("9% used");
    expect(words()).toContain("18k of 200k tokens");
  });

  it("shows each measured bot of a room with its own compact, and no start fresh", async () => {
    const members = [{ id: "s", name: "Scout" }, { id: "p", name: "Pixel" }, { id: "q", name: "Quill" }] as Bot[];
    const group = { id: "g1", memberContext: { s: { tokens: 170_000, window: 200_000 }, q: { tokens: 60_000, window: 200_000, compactRequested: true } } } as unknown as Group;
    await render({ group, members });
    expect(trigger().getAttribute("aria-label")).toBe("Context 85%");
    await press(trigger());
    expect([...panel()!.querySelectorAll("[data-context-member]")].map((row) => row.getAttribute("data-context-member"))).toEqual(["s", "q"]);
    expect(words()).toContain("Scout85% used");
    expect(words()).toContain("Compacts before its next turn.");
    expect(panel()!.querySelector("[data-context-fresh]")).toBeNull();
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!);
    expect(posted()).toEqual([["/api/groups/g1/members/s/compact", {}]]);
    await render({ group: { id: "g1", memberContext: null } as unknown as Group, members });
    expect(words()).toContain("No reading yet");
    expect(panel()!.className).toContain("overflow-x-hidden");
    expect(panel()!.querySelector("[class*='whitespace-normal']")).toBeTruthy();
  });

  it("in Advanced mode adds each room bot's tokens under its share, and keeps them out of Simple mode", async () => {
    const members = [{ id: "s", name: "Scout" }, { id: "q", name: "Quill" }] as Bot[];
    const group = { id: "g1", memberContext: { s: { tokens: 170_000, window: 200_000 }, q: { tokens: 41_400, window: 200_000 } } } as unknown as Group;
    const meters = () => [...panel()!.querySelectorAll("[data-context-member] [data-context-meter]")].map((meter) => [...meter.children].map((part) => part.textContent));
    await render({ group, members });
    await press(trigger());
    expect(meters()).toEqual([["Scout85% used", ""], ["Quill21% used", ""]]);
    await press(trigger());
    advancedMode();
    await render({ group, members });
    await press(trigger());
    expect(meters()).toEqual([["Scout85% used", "", "170k of 200k tokens"], ["Quill21% used", "", "41.4k of 200k tokens"]]);
    expect(requests()).toEqual([]);
    await press(trigger());
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect([...panel()!.querySelector("[data-context-meter]")!.children].map((part) => part.textContent)).toEqual(["68% used136k of 200k tokens", ""]);
  });
});


describe("the panel the server reading fills", () => {
  it("shows the window, the marks on the meter, the fold row and a one-line memory card", async () => {
    management = managed();
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect(panel()!.querySelector("[data-context-window]")!.textContent).toBe("Window 2");
    const scale = panel()!.querySelector("[data-context-scale]")!;
    expect(scale.getAttribute("aria-hidden")).toBeNull();
    const ticks = [...scale.querySelectorAll<HTMLElement>("[data-context-tick]")];
    expect(ticks.map((tick) => [tick.dataset.contextTick, tick.style.left])).toEqual([["quiet", "50%"], ["steer", "65%"], ["hard", "75%"]]);
    expect(ticks.map((tick) => tick.getAttribute("aria-label"))).toEqual([
      "50% · auto-compact when idle", "65% · the model is told to save notes", "75% · compact before the next turn",
    ]);
    expect(panel()!.querySelector("[data-context-next]")).toBeNull();
    expect(panel()!.querySelector("[data-context-tick-hint]")).toBeNull();
    expect(panel()!.querySelector("[data-context-fold]")!.textContent).toBe("14 tool results folded · ~38.2k saved");
    const memory = panel()!.querySelector("[data-context-memory]")!;
    expect(memory.tagName).toBe("BUTTON");
    expect(memory.textContent).toContain("Ship pagination");
    expect(memory.textContent).toContain("Add the test");
    expect(memory.textContent).toContain("2 minutes ago");
    expect(panel()!.querySelector("[data-context-memory-open]")!.textContent).not.toContain("may be out of date");
    expect(memory.querySelector("pre")).toBeNull();
    expect(memory.textContent).not.toContain("# Goal");
  });

  it("explains a marked line while focus or the pointer is on it, and forgets it after", async () => {
    management = managed();
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    const hard = panel()!.querySelector<HTMLElement>('[data-context-tick="hard"]')!;
    const steer = panel()!.querySelector<HTMLElement>('[data-context-tick="steer"]')!;
    await act(async () => { hard.focus(); });
    expect(panel()!.querySelector("[data-context-tick-hint]")!.textContent).toBe("75% · compact before the next turn");
    await act(async () => { hard.blur(); });
    expect(panel()!.querySelector("[data-context-tick-hint]")).toBeNull();
    await act(async () => { steer.focus(); });
    expect(panel()!.querySelector("[data-context-tick-hint]")!.textContent).toBe("65% · the model is told to save notes");
    await act(async () => { steer.blur(); });
    expect(panel()!.querySelector("[data-context-tick-hint]")).toBeNull();
  });

  it("opens the whole session note in a dialog of its own, and comes back to the button on Escape", async () => {
    management = managed({
      sessionMemory: {
        updatedAt: Date.now() - 120_000, stale: false, goal: "Ship pagination", nextStep: "Add the test", model: "qwen3.8-flash",
        full: "---\nthread: t1\nwindow: 1\nmodel: qwen3.8-flash\nupdated: 2026-12-24T05:00:00.000Z\n---\n\n# Goal\nShip pagination\n\n# Next step\nAdd the test\n",
      },
    });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-memory]")!);
    expect(panel()).toBeNull();
    const dialog = document.body.querySelector<HTMLElement>("[data-context-note-dialog]");
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    const text = dialog!.textContent ?? "";
    expect(text).toContain("Session notes");
    expect(text).toContain("Window 2");
    expect(text).toContain("Written by qwen3.8-flash");
    expect(text).toContain("Ship pagination");
    expect(text).toContain("Add the test");
    expect(text).not.toContain("thread: t1");
    expect(dialog!.querySelector("[data-context-note-meta]")!.textContent).not.toContain("may be out of date");
    expect(dialog!.querySelector("h1, h2, h3, p, li, strong")).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.body.querySelector("[data-context-note-dialog]")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes the note dialog from its button and its backdrop, and marks a stale note", async () => {
    management = managed({ sessionMemory: { updatedAt: Date.now() - 3_600_000, stale: true, goal: "Ship pagination", nextStep: "Add the test", model: "GLM-5.3-SE", full: "# Goal\nShip pagination\n" } });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-memory]")!);
    const dialog = () => document.body.querySelector<HTMLElement>("[data-context-note-dialog]");
    expect(dialog()!.querySelector("[data-context-note-meta]")!.textContent).toContain("may be out of date");
    await press(dialog()!.querySelector<HTMLButtonElement>("button[aria-label='Close']")!);
    expect(dialog()).toBeNull();
    await press(trigger());
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-memory]")!);
    const backdrop = document.body.querySelector<HTMLElement>("[data-context-note-backdrop]")!;
    await act(async () => { backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(dialog()).toBeNull();
  });

  it("leaves out the fold and memory rows when the server has neither, and draws no next-line text", async () => {
    management = managed({ fold: null, sessionMemory: null, next: null });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect(panel()!.querySelector("[data-context-fold]")).toBeNull();
    expect(panel()!.querySelector("[data-context-memory]")).toBeNull();
    expect(panel()!.querySelector("[data-context-next]")).toBeNull();
    expect(panel()!.querySelector("[data-context-tick-hint]")).toBeNull();
    expect(panel()!.querySelectorAll("[data-context-tick]")).toHaveLength(3);
  });

  it("marks an estimated reading, a stale memory card, a pending new window and a compaction pause", async () => {
    management = managed({
      estimated: true, newContext: { requested: true, reason: "context nearly full" },
      thrash: { cooling: true, until: Date.now() + 600_000 },
      sessionMemory: { updatedAt: Date.now() - 3_600_000, stale: true, goal: "Ship pagination", nextStep: "Add the test", full: "# Goal" },
    });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect(words()).toContain("≈68% used");
    expect(panel()!.querySelector("[data-context-memory]")!.textContent).toContain("may be out of date");
    expect(panel()!.querySelector("[data-context-new-context]")!.textContent).toContain("New window requested · before the next turn");
    expect(panel()!.querySelector("[data-context-new-context]")!.textContent).toContain("context nearly full");
    expect(panel()!.querySelector("[data-context-thrash]")!.textContent).toContain("Compaction paused until");
    expect(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!.title).toContain("Compaction paused until");
  });

  it("shows tokens alone when the window is unknown, and drops the stale reading while a summary waits for the next turn", async () => {
    advancedMode();
    management = managed({ windowKnown: false, percent: null });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect(words()).toContain("136k tokens");
    expect(words()).not.toContain("% used");
    expect(panel()!.querySelector("[data-context-scale]")).toBeNull();
    await press(trigger());
    management = managed();
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { messages: [line("m1", "user"), line("m2", "bot"), line("m3", "bot", "compaction")] }) });
    await press(trigger());
    expect(panel()!.querySelector("[data-context-meter]")).toBeNull();
    expect(panel()!.querySelector("[data-context-scale]")).toBeNull();
    expect(words()).toContain("No reading yet");
  });

  it("marks an estimated reading when the window is unknown and only tokens fit", async () => {
    management = managed({ windowKnown: false, percent: null, estimated: true, fold: null, sessionMemory: null });
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect(words()).toContain("≈136k tokens");
    expect(words()).not.toContain("% used");
    expect(panel()!.querySelector("[data-context-scale]")).toBeNull();
  });

  it("colours the control by the ladder lines rather than a fixed share", async () => {
    // 60% of the window is past a fixed half-way rule but still below the steer line.
    await render({ bot: chat({ tokens: 120_000, window: 200_000 }) });
    expect(trigger().className).not.toContain("text-warning");
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(trigger().className).toContain("text-warning");
    await render({ bot: chat({ tokens: 160_000, window: 200_000 }) });
    expect(trigger().className).toContain("text-danger");
  });

  it("falls back to the old panel when the server sends no management, and keeps one reading per open", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(requests()).toEqual([]);
    await press(trigger());
    expect(requests()).toEqual([["/api/bots/b1/context", { threadId: "t1" }]]);
    expect(panel()!.querySelector("[data-context-scale]")).toBeNull();
    expect(panel()!.querySelector("[data-context-window]")).toBeNull();
    expect(words()).toBe("Context68% usedCompact contextStart fresh");
  });

  it("gives each room member a meter and the same scale, with Compact still at hand", async () => {
    const members = [{ id: "s", name: "Scout" }, { id: "q", name: "Quill" }] as Bot[];
    const group = { id: "g1", memberContext: { s: { tokens: 170_000, window: 200_000 }, q: { tokens: 60_000, window: 200_000 } } } as unknown as Group;
    await render({ group, members });
    await press(trigger());
    const rows = [...panel()!.querySelectorAll("[data-context-member]")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector("[data-context-meter]")).not.toBeNull();
      expect(row.querySelectorAll("[data-context-scale] [data-context-tick]")).toHaveLength(3);
      expect(row.querySelector("[data-context-next]")).toBeNull();
      expect(row.querySelector("[data-context-compact]")).not.toBeNull();
    }
    const ticks = [...rows[0]!.querySelectorAll<HTMLElement>("[data-context-tick]")];
    expect(ticks.map((tick) => tick.getAttribute("aria-label"))).toEqual([
      "50% · auto-compact when idle", "65% · the model is told to save notes", "75% · compact before the next turn",
    ]);
    await press(rows[0]!.querySelector<HTMLButtonElement>("[data-context-compact]")!);
    expect(posted()).toEqual([["/api/groups/g1/members/s/compact", {}]]);
  });
});
describe("context readings", () => {
  it("turns tokens and a window into a share with a tone", () => {
    expect(contextReading(0, 200_000)).toBeNull();
    expect(contextReading(90_000, 200_000)).toEqual({ tokens: 90_000, window: 200_000, percent: 45, tone: "quiet" });
    expect(contextReading(136_000, 200_000)?.tone).toBe("warning");
    expect(contextReading(170_000, 200_000)?.tone).toBe("danger");
    expect(contextReading(170_000, undefined)).toEqual({ tokens: 170_000, window: undefined, percent: undefined, tone: "quiet" });
    expect(roomContextReadings({ memberContext: { a: { tokens: 0, window: 200_000 } } }, [{ id: "a" } as Bot])).toEqual([]);
  });


  it("places the threshold ticks on the bar and reads the server status as the meter reading", () => {
    const thresholds = { quiet: 100_000, steer: 130_000, hard: 150_000 };
    expect(thresholdScales(200_000, thresholds)).toEqual([{ line: "quiet", percent: 50 }, { line: "steer", percent: 65 }, { line: "hard", percent: 75 }]);
    expect(thresholdScales(200_000, { quiet: 400_000, steer: 500_000, hard: 600_000 }).map((tick) => tick.percent)).toEqual([100, 100, 100]);
    expect(thresholdScales(0, thresholds)).toEqual([]);
    expect(toneForThresholds(100_000, thresholds)).toBe("quiet");
    expect(toneForThresholds(130_000, thresholds)).toBe("warning");
    expect(toneForThresholds(150_000, thresholds)).toBe("danger");
    expect(contextReading(136_000, 200_000)?.estimated).toBeUndefined();
    expect(readingFromManagement(managed({ estimated: true }))).toEqual({ tokens: 136_000, window: 200_000, percent: 68, tone: "warning", estimated: true });
    expect(readingFromManagement(managed({ windowKnown: false, percent: null }))).toEqual({ tokens: 136_000, window: undefined, percent: undefined, tone: "warning" });
    expect(readingFromManagement(null)).toBeNull();
  });
  it("needs a window and something counted as used; the rest of the messages is what tools did not take", () => {
    expect(contextRows(null)).toBeNull();
    expect(contextRows({ tokens: 0, window: 1_000, categories: [{ id: "free_space", kind: "free", tokens: 1_000 }] })).toBeNull();
    expect(contextRows({ tokens: 100, window: 1_000, categories: [{ id: "messages", kind: "used", tokens: 100 }], messages: { toolCalls: 60, toolResults: 40, attachments: 0, assistant: 0, user: 0 } }))
      .toEqual([{ id: "toolCalls", tokens: 100, percent: 10 }]);
    expect(contextRows({ tokens: 100, window: 1_000, categories: [{ id: "messages", kind: "used", tokens: 100 }, { id: "compact_buffer", kind: "buffer", tokens: 50 }] }))
      .toEqual([{ id: "messages", tokens: 100, percent: 10 }, { id: "reserved", tokens: 50, percent: 5 }]);
  });
});
