import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContextMemoryBrief } from "../../shared/context-management.ts";

/** Session notes, window records and the new-context marker live here; the external note-taker (maintain.mjs) and the
 * context MCP server write the first two, the server writes window records and reads the marker. Contract:
 * specs/001-layered-context-management/contracts/session-memory-files.md. */
export const SESSION_DIR_PARTS = ["workspaces", "memory", "sessions"] as const;
export const STALE_NOTE_MS = 30 * 60_000;

export interface SessionNoteMeta {
  thread?: string;
  window?: number;
  throughEvent?: string;
  updatedAt: number;
  tokensAtUpdate?: number;
  windowTokens?: number;
  model?: string;
}

export interface NewContextMarker {
  reason: string;
  at?: string;
  requestedBy?: string;
}

export interface WindowRecord {
  window: number;
  at: string;
  reason: string;
  foldedThroughId: string;
  firstKeptId: string;
  windowTokens: number;
}

export function sessionDir(botId: string, dataDir: string): string {
  return join(dataDir, ...SESSION_DIR_PARTS.slice(0, 1), botId, ...SESSION_DIR_PARTS.slice(1));
}

export function sessionNotePath(botId: string, threadId: string, dataDir: string): string {
  return join(sessionDir(botId, dataDir), `${threadId}.md`);
}

export function windowsPath(botId: string, threadId: string, dataDir: string): string {
  return join(sessionDir(botId, dataDir), `${threadId}.windows.json`);
}

export function newContextPath(botId: string, threadId: string, dataDir: string): string {
  return join(sessionDir(botId, dataDir), `${threadId}.new-context.json`);
}

export function thrashPath(dataDir: string): string {
  return join(dataDir, "context-thrash.json");
}

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

/** The session note for a conversation (markdown, at most 8KB), or null when the note-taker has not written one. */
export function readSessionMemory(botId: string, threadId: string, dataDir: string): string | null {
  const text = readText(sessionNotePath(botId, threadId, dataDir));
  const trimmed = text?.trim();
  return trimmed ? trimmed : null;
}

/** The `---` frontmatter block as key -> raw value. */
function frontmatter(md: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = md.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return out;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === "---") break;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    out.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return out;
}

export function parseMeta(md: string): SessionNoteMeta {
  const meta = frontmatter(md);
  const numeric = (key: string): number | undefined => {
    const value = Number(meta.get(key));
    return Number.isFinite(value) ? value : undefined;
  };
  const updated = Date.parse(meta.get("updated") ?? "");
  return {
    ...(meta.has("thread") ? { thread: meta.get("thread") } : {}),
    ...(numeric("window") !== undefined ? { window: numeric("window")! } : {}),
    ...(meta.has("throughEvent") ? { throughEvent: meta.get("throughEvent") } : {}),
    updatedAt: Number.isFinite(updated) ? updated : 0,
    ...(numeric("tokensAtUpdate") !== undefined ? { tokensAtUpdate: numeric("tokensAtUpdate")! } : {}),
    ...(numeric("windowTokens") !== undefined ? { windowTokens: numeric("windowTokens")! } : {}),
    ...(meta.has("model") ? { model: meta.get("model") } : {}),
  };
}

/** The text under `# <name>` up to the next level-1 heading, whitespace collapsed; "" when the section is absent. */
export function sectionOf(md: string, name: string): string {
  const lines = md.split(/\r?\n/);
  const heading = new RegExp(`^#\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^#\s+/.test(lines[index]!)) { end = index; break; }
  }
  return lines.slice(start + 1, end).join(" ").replace(/\s+/g, " ").trim();
}

/** Goal and Next step from a note, joined and cut to `maxChars`, for the pin and the panel card. */
export function memoryBrief(md: string, maxChars: number, now: number = Date.now()): ContextMemoryBrief {
  const meta = parseMeta(md);
  const cap = Math.max(0, Math.floor(maxChars));
  return {
    updatedAt: meta.updatedAt,
    stale: meta.updatedAt <= 0 || now - meta.updatedAt > STALE_NOTE_MS,
    goal: sectionOf(md, "Goal").slice(0, cap),
    nextStep: sectionOf(md, "Next step").slice(0, cap),
    ...(meta.model ? { model: meta.model } : {}),
  };
}

/** The model's pending new-window request, or null. A damaged marker still counts as a request. */
export function pendingNewContext(botId: string, threadId: string, dataDir: string): NewContextMarker | null {
  const path = newContextPath(botId, threadId, dataDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return { reason: typeof record.reason === "string" && record.reason ? record.reason : "requested" };
    }
    return { reason: "requested" };
  } catch {
    return { reason: "requested" };
  }
}

export function readWindows(botId: string, threadId: string, dataDir: string): WindowRecord[] {
  const text = readText(windowsPath(botId, threadId, dataDir));
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    // Older files were a bare array; the note-taker and the packaged patch read and write {version, windows}.
    const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? (parsed as { windows?: unknown }).windows : null;
    return Array.isArray(rows) ? rows.filter((row): row is WindowRecord => Boolean(row) && typeof row === "object") : [];
  } catch {
    return [];
  }
}

export interface NewContextRecordInput {
  foldedThroughId: string;
  firstKeptId: string;
  windowTokens: number;
}

/** Record the new window, bump the note's `window:` line and drop the marker. Returns the new window number (0 when the
 * note and its directory are unreachable, in which case the marker is kept for the next attempt). */
export function noteNewContext(botId: string, threadId: string, request: NewContextMarker, record: NewContextRecordInput, dataDir: string): number {
  const dir = sessionDir(botId, dataDir);
  try {
    mkdirSync(dir, { recursive: true });
    const existing = readWindows(botId, threadId, dataDir);
    const windowNumber = existing.length + 1;
    if (existsSync(windowsPath(botId, threadId, dataDir)) && existing.length === 0) {
      try { writeFileSync(`${windowsPath(botId, threadId, dataDir)}.bak`, readFileSync(windowsPath(botId, threadId, dataDir), "utf8"), "utf8"); } catch {}
    }
    const next: WindowRecord[] = [...existing, {
      window: windowNumber,
      at: new Date().toISOString(),
      reason: String(request.reason ?? "requested").slice(0, 200),
      foldedThroughId: record.foldedThroughId,
      firstKeptId: record.firstKeptId,
      windowTokens: Math.max(0, Math.floor(record.windowTokens)),
    }];
    atomicWrite(windowsPath(botId, threadId, dataDir), JSON.stringify({ version: 1, windows: next, updatedAt: new Date().toISOString() }, null, 2));
    const note = sessionNotePath(botId, threadId, dataDir);
    if (existsSync(note)) {
      const text = readFileSync(note, "utf8");
      // The note names the window it lives in: the one that just opened, not the switch it recorded.
      if (/^window:\s*\d+/m.test(text)) writeFileSync(note, text.replace(/^window:\s*\d+/m, `window: ${windowNumber + 1}`), "utf8");
    }
    rmSync(newContextPath(botId, threadId, dataDir), { force: true });
    return windowNumber;
  } catch {
    return 0;
  }
}

function readThrash(dataDir: string): Record<string, number> {
  const text = readText(thrashPath(dataDir));
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** Epoch ms the thread's compaction pause ends, or null when it is not cooling. */
export function thrashUntil(threadId: string, dataDir: string, now: number = Date.now()): number | null {
  const until = readThrash(dataDir)[threadId];
  return typeof until === "number" && until > now ? until : null;
}

export function thrashCooling(threadId: string, dataDir: string, now: number = Date.now()): boolean {
  return thrashUntil(threadId, dataDir, now) !== null;
}

/** Park automatic compaction for this thread for `minutes` after a fold that did not shrink the context. */
export function noteThrash(threadId: string, minutes: number, dataDir: string, now: number = Date.now()): void {
  try {
    const state = readThrash(dataDir);
    for (const [key, until] of Object.entries(state)) if (until <= now) delete state[key];
    state[threadId] = now + Math.max(1, minutes) * 60_000;
    atomicWrite(thrashPath(dataDir), JSON.stringify(state, null, 2));
  } catch {}
}

/** Test helper: the newest mtime of the session directory, to prove a call did not write. */
export function sessionDirMtime(botId: string, dataDir: string): number {
  try {
    return statSync(sessionDir(botId, dataDir)).mtimeMs;
  } catch {
    return 0;
  }
}