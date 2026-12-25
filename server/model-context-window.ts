import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultDataDir } from "./data-dir.ts";
import { injectedContextWindow } from "./drivers/local-inject.ts";

type WindowRule = { pattern: string; value: number; re: RegExp };

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (const ch of pattern) {
    source += ch === "*" ? ".*" : "\\^$+?.()|{}[]".includes(ch) ? "\\" + ch : ch;
  }
  return new RegExp(source + "$", "i");
}

/** Windows a person configured for model ids whose provider names no limit, from `<data dir>/model-windows.json`.
 * Keys are exact model ids or globs (`glm-*`); exact ids win, then the longest pattern. The file is theirs:
 * a missing or malformed one simply gives no rules. */
export function readModelWindowsFile(file: string): WindowRule[] {
  const rules: WindowRule[] = [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { models?: Record<string, unknown> };
    for (const [pattern, raw] of Object.entries(parsed.models ?? {})) {
      const key = pattern.trim();
      const value = typeof raw === "number" ? raw : (raw as { contextWindow?: unknown } | null)?.contextWindow;
      if (!key || typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
      rules.push({ pattern: key, value, re: globToRegExp(key) });
    }
  } catch { /* a missing or malformed file leaves the built-in rules in charge */ }
  const star = (r: WindowRule) => (r.pattern.includes("*") ? 1 : 0);
  return rules.sort((a, b) => star(a) - star(b) || b.pattern.length - a.pattern.length || (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0));
}

let dataDir: string | null | undefined;
let cached: { file: string; stamp: string; rules: WindowRule[] } | null = null;

function configuredContextWindow(model: string): number | undefined {
  if (dataDir === undefined) {
    try { dataDir = defaultDataDir(); } catch { dataDir = null; }
  }
  if (!dataDir) return undefined;
  const file = join(dataDir, "model-windows.json");
  try {
    const stat = statSync(file);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (cached?.file !== file || cached.stamp !== stamp) cached = { file, stamp, rules: readModelWindowsFile(file) };
  } catch {
    cached = null;
    return undefined;
  }
  return cached?.rules.find((rule) => rule.re.test(model))?.value;
}

export function modelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const local = injectedContextWindow(model);
  if (local) return local;
  const configured = configuredContextWindow(model);
  if (configured) return configured;
  const id = model.toLowerCase();
  // Opus and Sonnet 5.5 and 5.6, and Fable 5.2, are 1M without a `[1m]` suffix: only the exact slug, alone or after a slash or provider dot.
  if (/(?:^|[/.])claude-(?:(?:opus|sonnet)-5[-.][56]|fable-5(?:-2|\.2))$/.test(id)) return 1_000_000;
  if (/claude/.test(id) || /^(opus|sonnet|haiku|fable)\b/.test(id)) return /\[1m\]|-1m\b|1m-context/.test(id) ? 1_000_000 : 200_000;
  if (/^(gpt-5|o[34]\b|codex)/.test(id)) return 272_000;
  if (id.startsWith("gpt-4.1")) return 1_000_000;
  if (/gemini/.test(id)) return 1_000_000;
  if (id === "grok-4.7") return 500_000;
  if (id.startsWith("grok")) return 256_000;
  return undefined;
}
