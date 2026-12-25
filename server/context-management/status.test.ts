import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContextBreakdown } from "../../shared/context-breakdown.ts";
import type { ModelCatalog } from "../contracts.ts";
import { clearFoldMemory, estimateTokens, rememberFold } from "./fold.ts";
import { newContextPath, noteThrash, sessionNotePath, windowsPath } from "./session-memory.ts";
import { managementStatus, type StatusMessage } from "./status.ts";

const bot = "bot-1";
const thread = "thread-1";
const catalog: ModelCatalog = { default: "m", options: [{ id: "m", label: "M", contextWindow: 409_600 }] };
const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-status-"));
  dirs.push(dir);
  return dir;
};
const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
};

afterEach(() => {
  clearFoldMemory();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("managementStatus", () => {
  it("renders a known reading against the model window", () => {
    const status = managementStatus({
      botId: bot, threadId: thread, model: "m", catalog, messages: [],
      reading: { tokens: 214_331, window: 409_600 }, compactAt: 0.75, dataDir: fixture(), now: 1_000,
    });
    expect(status).toEqual({
      tokens: 214_331,
      window: 409_600,
      windowKnown: true,
      percent: 52.3,
      estimated: false,
      thresholds: { floor: 35_000, quiet: 204_800, steer: 266_240, hard: 307_200, reactive: 393_216, overflow: 393_216 },
      next: { line: "steer", tokensAway: 51_909, action: "steer-hint" },
      belowFloor: false,
      fold: null,
      windowState: { number: 1, count: 0 },
      sessionMemory: null,
      newContext: null,
      thrash: null,
      compaction: null,
      providerCompacts: false,
    });
  });

  it("marks an unknown window and withholds the percentage", () => {
    const status = managementStatus({ botId: bot, threadId: thread, model: undefined, messages: [], dataDir: fixture(), now: 1_000 });
    expect(status.windowKnown).toBe(false);
    expect(status.window).toBe(128_000);
    expect(status.percent).toBeNull();
    expect(status.estimated).toBe(true);
    expect(status.tokens).toBe(estimateTokens([]));
  });

  it("falls back to a byte estimate when there is no reading, and ignores a reading from before a rewind", () => {
    const messages = [{ role: "user", content: "x".repeat(4000) }] as unknown as StatusMessage[];
    const estimated = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages, dataDir: fixture(), now: 1_000 });
    expect(estimated.estimated).toBe(true);
    expect(estimated.tokens).toBe(estimateTokens(messages));

    const rewound = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], reading: { tokens: 214_331, window: 409_600 }, rewound: true, dataDir: fixture(), now: 1_000 });
    expect(rewound.estimated).toBe(true);
    expect(rewound.tokens).toBe(estimateTokens([]));
  });

  it("reads the window count, session note, pending request and cooldown from disk", () => {
    const dir = fixture();
    const now = Date.parse("2026-12-24T06:00:00.000Z");
    const updated = new Date(now - 60_000).toISOString();
    const note = `---\nwindow: 2\nupdated: ${updated}\n---\n\n# Goal\nKeep the report short\n\n# Next step\nSend it\n`;
    write(sessionNotePath(bot, thread, dir), note);
    write(windowsPath(bot, thread, dir), JSON.stringify({ version: 1, windows: [{ window: 1, at: "2026-12-24T04:00:00.000Z", reason: "full", foldedThroughId: "a", firstKeptId: "b", windowTokens: 409_600 }] }));
    write(newContextPath(bot, thread, dir), JSON.stringify({ reason: "nearly full" }));
    noteThrash(thread, 10, dir, now);

    const status = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], reading: { tokens: 100_000, window: 409_600 }, dataDir: dir, now });
    expect(status.windowState).toEqual({ number: 2, count: 1 });
    expect(status.sessionMemory).toEqual({ updatedAt: now - 60_000, stale: false, goal: "Keep the report short", nextStep: "Send it", full: note.trim() });
    expect(status.newContext).toEqual({ requested: true, reason: "nearly full" });
    expect(status.thrash).toEqual({ cooling: true, until: now + 600_000 });
  });

  it("marks a session note stale when it was last written long ago", () => {
    const dir = fixture();
    const now = Date.parse("2026-12-24T06:00:00.000Z");
    write(sessionNotePath(bot, thread, dir), `---\nupdated: ${new Date(now - 31 * 60_000).toISOString()}\n---\n\n# Goal\nOld goal\n`);
    const status = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], dataDir: dir, now });
    expect(status.sessionMemory).toMatchObject({ stale: true, goal: "Old goal", nextStep: "" });
  });

  it("drops an expired cooldown", () => {
    const dir = fixture();
    noteThrash(thread, 10, dir, 0);
    expect(managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], dataDir: dir, now: 600_001 }).thrash).toBeNull();
  });

  it("starts the ladder from the last compaction record and reports it", () => {
    const messages: StatusMessage[] = [{ kind: "compaction", at: 1234, createdAt: 999, compaction: { tokensBefore: 300_000, by: "new_context" } }];
    const status = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages, reading: { tokens: 320_000, window: 409_600 }, dataDir: fixture(), now: 1_000 });
    expect(status.compaction).toEqual({ tokensBefore: 300_000, by: "new_context", at: 1234 });
    expect(status.thresholds.floor).toBe(335_000);
    expect(status.thresholds.quiet).toBe(370_000);
    expect(status.belowFloor).toBe(true);
    expect(status.next).toEqual({ line: "quiet", tokensAway: 50_000, action: "idle-compact" });
  });

  it("prefers the task context floor, falls back to createdAt and skips fresh records", () => {
    const dir = fixture();
    const withFloor = managementStatus({
      botId: bot, threadId: thread, model: "m", catalog,
      task: { contextFloor: 100_000 },
      reading: { tokens: 150_000, window: 409_600 },
      messages: [{ kind: "compaction", createdAt: 555, compaction: { tokensBefore: 300_000 } }],
      dataDir: dir, now: 1_000,
    });
    expect(withFloor.thresholds.floor).toBe(135_000);
    expect(withFloor.compaction).toEqual({ tokensBefore: 300_000, by: "harness", at: 555 });

    const fresh = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [{ kind: "compaction", at: 1, compaction: { tokensBefore: 300_000, by: "harness", fresh: true } }], dataDir: dir, now: 1_000 });
    expect(fresh.compaction).toBeNull();
  });

  it("reports the fold from the input or from the remembered pass", () => {
    const dir = fixture();
    const given = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], fold: { folded: 3, bytesSaved: 800, tokensSaved: 200 }, dataDir: dir, now: 1_000 });
    expect(given.fold).toEqual({ folded: 3, bytesSaved: 800, tokensSaved: 200 });

    rememberFold(thread, { folded: 4, bytesSaved: 1600 });
    const remembered = managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], dataDir: dir, now: 1_000 });
    expect(remembered.fold).toEqual({ folded: 4, bytesSaved: 1600, tokensSaved: 400 });
  });

  it("reports whether the engine compacts on its own", () => {
    const dir = fixture();
    expect(managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], providerCompacts: true, dataDir: dir, now: 1_000 }).providerCompacts).toBe(true);
    expect(managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], breakdown: { autoCompact: true } as ContextBreakdown, dataDir: dir, now: 1_000 }).providerCompacts).toBe(true);
    expect(managementStatus({ botId: bot, threadId: thread, model: "m", catalog, messages: [], dataDir: dir, now: 1_000 }).providerCompacts).toBe(false);
  });
});
