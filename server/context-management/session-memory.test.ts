import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STALE_NOTE_MS, memoryBrief, newContextPath, noteNewContext, noteThrash, parseMeta, pendingNewContext, readSessionMemory, readWindows, sectionOf, sessionDir, sessionNotePath, thrashCooling, thrashUntil, windowsPath } from "./session-memory.ts";

const bot = "bot-1";
const thread = "thread-1";
const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-session-"));
  dirs.push(dir);
  return dir;
};
const write = (path: string, text: string): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, "utf8");
};

const note = [
  "---",
  "thread: thread-1",
  "window: 1",
  "throughEvent: evt_1",
  "updated: 2026-12-24T05:00:00.000Z",
  "tokensAtUpdate: 214331",
  "windowTokens: 409600",
  "model: GLM-5.3-SE",
  "---",
  "",
  "# Goal",
  "  Keep   the",
  "report short  ",
  "",
  "# Constraints",
  "No data loss",
  "",
  "# Next step",
  "Send it now",
  "",
].join("\n");
const updatedAt = Date.parse("2026-12-24T05:00:00.000Z");
const record = { foldedThroughId: "msg_a", firstKeptId: "msg_b", windowTokens: 409_600 };

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("paths", () => {
  it("keeps the session files under workspaces/<bot>/memory/sessions", () => {
    expect(sessionDir(bot, "C:/data")).toBe(join("C:/data", "workspaces", bot, "memory", "sessions"));
    expect(sessionNotePath(bot, thread, "C:/data")).toBe(join("C:/data", "workspaces", bot, "memory", "sessions", `${thread}.md`));
    expect(windowsPath(bot, thread, "C:/data")).toContain(`${thread}.windows.json`);
    expect(newContextPath(bot, thread, "C:/data")).toContain(`${thread}.new-context.json`);
  });
});

describe("readSessionMemory", () => {
  it("returns null when the note is missing or blank", () => {
    const dir = fixture();
    expect(readSessionMemory(bot, thread, dir)).toBeNull();
    write(sessionNotePath(bot, thread, dir), "   \n\n");
    expect(readSessionMemory(bot, thread, dir)).toBeNull();
  });

  it("returns the note trimmed", () => {
    const dir = fixture();
    write(sessionNotePath(bot, thread, dir), `\n${note}\n`);
    expect(readSessionMemory(bot, thread, dir)).toBe(note.trim());
  });
});

describe("parseMeta and sectionOf", () => {
  it("reads the frontmatter keys", () => {
    expect(parseMeta(note)).toEqual({
      thread,
      window: 1,
      throughEvent: "evt_1",
      updatedAt,
      tokensAtUpdate: 214_331,
      windowTokens: 409_600,
      model: "GLM-5.3-SE",
    });
  });

  it("yields updatedAt 0 when the frontmatter is missing or the date is broken", () => {
    expect(parseMeta("# Goal\nShip it").updatedAt).toBe(0);
    expect(parseMeta("---\nupdated: not-a-date\n---\n# Goal\nShip it").updatedAt).toBe(0);
  });

  it("collapses the section text and returns empty for a missing one", () => {
    expect(sectionOf(note, "Goal")).toBe("Keep the report short");
    expect(sectionOf(note, "Next step")).toBe("Send it now");
    expect(sectionOf(note, "Artifacts")).toBe("");
    expect(sectionOf(note, "goal")).toBe("Keep the report short");
  });
});

describe("memoryBrief", () => {
  it("returns the goal, next step and freshness", () => {
    expect(memoryBrief(note, 400, updatedAt + 60_000)).toEqual({
      updatedAt,
      stale: false,
      goal: "Keep the report short",
      nextStep: "Send it now",
      model: "GLM-5.3-SE",
    });
    expect(memoryBrief(note.replace("model: GLM-5.3-SE\n", ""), 400, updatedAt + 60_000)).not.toHaveProperty("model");
  });

  it("marks a note stale after half an hour or when undated", () => {
    expect(memoryBrief(note, 400, updatedAt + STALE_NOTE_MS + 1).stale).toBe(true);
    expect(memoryBrief("# Goal\nx", 400, Date.now()).stale).toBe(true);
  });

  it("cuts both sections to maxChars", () => {
    const brief = memoryBrief(`# Goal\n${"g".repeat(500)}\n\n# Next step\n${"n".repeat(500)}`, 10);
    expect(brief.goal).toBe("g".repeat(10));
    expect(brief.nextStep).toBe("n".repeat(10));
  });
});

describe("pendingNewContext", () => {
  it("returns null when there is no marker", () => {
    expect(pendingNewContext(bot, thread, fixture())).toBeNull();
  });

  it("returns the requested reason", () => {
    const dir = fixture();
    write(newContextPath(bot, thread, dir), JSON.stringify({ reason: "context nearly full", at: "2026-12-24T05:09:31.000Z", requestedBy: "model" }));
    expect(pendingNewContext(bot, thread, dir)).toEqual({ reason: "context nearly full" });
  });

  it("still counts a damaged or empty marker as a request", () => {
    const dir = fixture();
    write(newContextPath(bot, thread, dir), "{ not json");
    expect(pendingNewContext(bot, thread, dir)).toEqual({ reason: "requested" });
    write(newContextPath(bot, thread, dir), "{}");
    expect(pendingNewContext(bot, thread, dir)).toEqual({ reason: "requested" });
    write(newContextPath(bot, thread, dir), "[]");
    expect(pendingNewContext(bot, thread, dir)).toEqual({ reason: "requested" });
  });
});

describe("readWindows", () => {
  const row = { window: 1, at: "2026-12-24T04:55:00.000Z", reason: "full", foldedThroughId: "a", firstKeptId: "b", windowTokens: 409_600 };

  it("returns an empty list when missing or corrupt", () => {
    const dir = fixture();
    expect(readWindows(bot, thread, dir)).toEqual([]);
    write(windowsPath(bot, thread, dir), "{ broken");
    expect(readWindows(bot, thread, dir)).toEqual([]);
    write(windowsPath(bot, thread, dir), JSON.stringify({ version: 1 }));
    expect(readWindows(bot, thread, dir)).toEqual([]);
  });

  it("reads the {version, windows} object the note-taker writes", () => {
    const dir = fixture();
    write(windowsPath(bot, thread, dir), JSON.stringify({ version: 1, windows: [row], updatedAt: "2026-12-24T04:55:00.000Z" }));
    expect(readWindows(bot, thread, dir)).toEqual([row]);
  });

  it("still reads a legacy bare array", () => {
    const dir = fixture();
    write(windowsPath(bot, thread, dir), JSON.stringify([row]));
    expect(readWindows(bot, thread, dir)).toEqual([row]);
  });
});

describe("noteNewContext", () => {
  it("appends the first window as {version, windows}, bumps the note window and drops the marker", () => {
    const dir = fixture();
    write(sessionNotePath(bot, thread, dir), note);
    write(newContextPath(bot, thread, dir), JSON.stringify({ reason: "context nearly full" }));

    expect(noteNewContext(bot, thread, { reason: "context nearly full" }, record, dir)).toBe(1);

    const raw = JSON.parse(readFileSync(windowsPath(bot, thread, dir), "utf8")) as { version: number; updatedAt: string; windows: Record<string, unknown>[] };
    expect(raw.version).toBe(1);
    expect(raw.updatedAt).toEqual(expect.any(String));
    expect(raw.windows).toHaveLength(1);
    expect(raw.windows[0]).toMatchObject({ window: 1, reason: "context nearly full", foldedThroughId: "msg_a", firstKeptId: "msg_b", windowTokens: 409_600 });
    expect(raw.windows[0]!.at).toEqual(expect.any(String));
    expect(readWindows(bot, thread, dir)).toEqual(raw.windows);

    const after = readFileSync(sessionNotePath(bot, thread, dir), "utf8");
    expect(after).toMatch(/^window: 2$/m);
    expect(after).toContain("thread: thread-1");
    expect(after).toContain("# Next step\nSend it now");
    expect(existsSync(newContextPath(bot, thread, dir))).toBe(false);
  });

  it("appends further windows and keeps the note at the current window number", () => {
    const dir = fixture();
    write(sessionNotePath(bot, thread, dir), note.replace("window: 1", "window: 2"));
    write(windowsPath(bot, thread, dir), JSON.stringify({ version: 1, windows: [{ ...record, window: 1, at: "2026-12-24T04:00:00.000Z", reason: "first" }] }));

    expect(noteNewContext(bot, thread, { reason: "second" }, record, dir)).toBe(2);
    const windows = readWindows(bot, thread, dir);
    expect(windows.map((w) => w.window)).toEqual([1, 2]);
    expect(windows[1]).toMatchObject({ window: 2, reason: "second" });
    expect(readFileSync(sessionNotePath(bot, thread, dir), "utf8")).toMatch(/^window: 3$/m);
    expect(existsSync(`${windowsPath(bot, thread, dir)}.bak`)).toBe(false);
  });

  it("converts a legacy array file in place", () => {
    const dir = fixture();
    write(windowsPath(bot, thread, dir), JSON.stringify([{ ...record, window: 1, at: "2026-12-24T04:00:00.000Z", reason: "first" }]));

    expect(noteNewContext(bot, thread, { reason: "second" }, record, dir)).toBe(2);
    const raw = JSON.parse(readFileSync(windowsPath(bot, thread, dir), "utf8")) as { version: number; windows: { window: number }[] };
    expect(raw.version).toBe(1);
    expect(raw.windows.map((w) => w.window)).toEqual([1, 2]);
  });

  it("backs up a corrupt file before replacing it", () => {
    const dir = fixture();
    write(windowsPath(bot, thread, dir), "{ broken");

    expect(noteNewContext(bot, thread, { reason: "full" }, record, dir)).toBe(1);
    expect(readFileSync(`${windowsPath(bot, thread, dir)}.bak`, "utf8")).toBe("{ broken");
    expect(readWindows(bot, thread, dir).map((w) => w.window)).toEqual([1]);
  });

  it("works without a session note and truncates a long reason", () => {
    const dir = fixture();
    expect(noteNewContext(bot, thread, { reason: "r".repeat(500) }, { ...record, windowTokens: -5 }, dir)).toBe(1);
    const [first] = readWindows(bot, thread, dir);
    expect(first!.reason).toHaveLength(200);
    expect(first!.windowTokens).toBe(0);
  });

  it("returns 0 when the session directory cannot be created", () => {
    const dir = fixture();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    expect(noteNewContext(bot, thread, { reason: "full" }, record, blocker)).toBe(0);
  });
});

describe("thrash state", () => {
  it("is not cooling without a file or once the pause has passed", () => {
    const dir = fixture();
    expect(thrashCooling(thread, dir, 1_000)).toBe(false);
    expect(thrashUntil(thread, dir, 1_000)).toBeNull();

    noteThrash(thread, 10, dir, 1_000);
    expect(thrashUntil(thread, dir, 1_000)).toBe(1_000 + 600_000);
    expect(thrashCooling(thread, dir, 1_000)).toBe(true);
    expect(thrashCooling(thread, dir, 1_000 + 599_999)).toBe(true);
    expect(thrashCooling(thread, dir, 1_000 + 600_000)).toBe(false);
    expect(thrashCooling("other-thread", dir, 1_000)).toBe(false);
  });

  it("purges expired entries when a new pause is recorded and clamps short cooldowns to a minute", () => {
    const dir = fixture();
    noteThrash("old-thread", 10, dir, 0);
    noteThrash("new-thread", 0, dir, 700_000);
    const raw = JSON.parse(readFileSync(join(dir, "context-thrash.json"), "utf8")) as Record<string, number>;
    expect(Object.keys(raw)).toEqual(["new-thread"]);
    expect(raw["new-thread"]).toBe(700_000 + 60_000);
  });

  it("treats a corrupt state file as empty", () => {
    const dir = fixture();
    write(join(dir, "context-thrash.json"), "[1,2,3]");
    expect(thrashCooling(thread, dir, 0)).toBe(false);
    noteThrash(thread, 10, dir, 0);
    expect(thrashCooling(thread, dir, 0)).toBe(true);
  });
});
