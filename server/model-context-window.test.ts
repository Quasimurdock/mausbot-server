import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelContextWindow, readModelWindowsFile } from "./model-context-window.ts";

describe("model context window fallback", () => {
  it("knows the common families and stays silent otherwise", () => {
    expect(modelContextWindow("claude-sonnet-5")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-sonnet-5.5")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-sonnet-5-50")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5-local")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5garbage")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-sonnet-5-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-opus-5.5")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-opus-5-50")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5-local")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5garbage")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-opus-5-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-6")).toBe(1_000_000);
    expect(modelContextWindow("claude-sonnet-5-6")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-opus-5.6")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-sonnet-5-6")).toBe(1_000_000);
    expect(modelContextWindow("claude-opus-5-60")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-6-local")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5[1m]")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5-2")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5.2")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-fable-5.2")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-fable-5-2")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5-20")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5-2-local")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-fable-5-2")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5-1")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5")).toBe(200_000);
    expect(modelContextWindow("gpt-5.6-sol")).toBe(272_000);
    expect(modelContextWindow("gpt-4.1-mini")).toBe(1_000_000);
    expect(modelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(modelContextWindow("grok-4.7")).toBe(500_000);
    expect(modelContextWindow("grok-4")).toBe(256_000);
    expect(modelContextWindow("MiniMax-M3")).toBeUndefined();
    expect(modelContextWindow(undefined)).toBeUndefined();
  });
});

describe("configured model windows", () => {
  it("reads the person's model-windows.json, preferring exact ids over globs and longer globs over shorter", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-model-windows-"));
    try {
      const file = join(dir, "model-windows.json");
      writeFileSync(file, JSON.stringify({ version: 1, models: { "*-SE": 500000, "GLM-5.3-SE": 409600, "glm-*": 1000000, "deepseek-v4-flash-ds": 1000000, "deepseek-v4-flash*": 200000, bad: -1, text: "x", odd: { contextWindow: 262144 } } }));
      const rules = readModelWindowsFile(file);
      const window = (model: string) => rules.find((r) => r.re.test(model))?.value;
      expect(window("GLM-5.3-SE")).toBe(409600);
      expect(window("glm-5.2")).toBe(1000000);
      expect(window("deepseek-v4-flash-ds")).toBe(1000000);
      expect(window("deepseek-v4-flash-1214")).toBe(200000);
      expect(window("odd")).toBe(262144);
      expect(window("coding-se")).toBe(500000);
      expect(window("bad")).toBeUndefined();
      expect(window("text")).toBeUndefined();
      expect(readModelWindowsFile(join(dir, "missing.json")).length).toBe(0);
      writeFileSync(file, "not json");
      expect(readModelWindowsFile(file).length).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
