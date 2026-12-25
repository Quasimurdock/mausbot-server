import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_MANAGE, contextManagementHost, contextSettings, manageContextSettings, mergeContextConfig, setContextManagementHost } from "./settings.ts";

afterEach(() => setContextManagementHost(null));

describe("contextSettings", () => {
  it("returns the rolled-out defaults when nothing is configured", () => {
    expect(contextSettings(undefined)).toEqual(DEFAULT_CONTEXT_MANAGE);
    expect(contextSettings(null)).toEqual(DEFAULT_CONTEXT_MANAGE);
    expect(contextSettings({})).toEqual(DEFAULT_CONTEXT_MANAGE);
    expect(DEFAULT_CONTEXT_MANAGE).toMatchObject({
      enabled: true,
      l2: { startFraction: 0.4, keepToolResults: 6, minBytes: 400 },
      retry: { shrinkOnLength: true },
      remind: { reminderTokens: 6_144, fallbackTokens: 16_384 },
      pin: { startFraction: 0.4, maxChars: 400 },
      thrash: { cooldownMinutes: 10 },
    });
  });

  it("merges partial settings over the defaults and honours enabled:false", () => {
    const custom = contextSettings({ manage: { enabled: false, l2: { keepToolResults: 3 }, pin: { maxChars: 200 } } });
    expect(custom.enabled).toBe(false);
    expect(custom.l2).toEqual({ startFraction: 0.4, keepToolResults: 3, minBytes: 400 });
    expect(custom.pin).toEqual({ startFraction: 0.4, maxChars: 200 });
    expect(custom.remind).toEqual(DEFAULT_CONTEXT_MANAGE.remind);
  });

  it("clamps out-of-range numbers instead of failing", () => {
    const low = contextSettings({ manage: {
      l2: { startFraction: 0, keepToolResults: 0, minBytes: -50 },
      remind: { reminderTokens: -1, fallbackTokens: -1 },
      pin: { startFraction: -1, maxChars: 1 },
      thrash: { cooldownMinutes: 0 },
    } });
    expect(low.l2).toEqual({ startFraction: 0.05, keepToolResults: 1, minBytes: 0 });
    expect(low.remind).toEqual({ reminderTokens: 0, fallbackTokens: 0 });
    expect(low.pin).toEqual({ startFraction: 0, maxChars: 50 });
    expect(low.thrash.cooldownMinutes).toBe(1);

    const high = contextSettings({ manage: {
      l2: { startFraction: 9, keepToolResults: 999, minBytes: 1e9 },
      pin: { startFraction: 9, maxChars: 999_999 },
      thrash: { cooldownMinutes: 999 },
    } });
    expect(high.l2).toEqual({ startFraction: 0.95, keepToolResults: 50, minBytes: 100_000 });
    expect(high.pin).toEqual({ startFraction: 0.95, maxChars: 2_000 });
    expect(high.thrash.cooldownMinutes).toBe(120);
  });

  it("reads a saved summary model and treats a damaged one as following the bot", () => {
    expect(DEFAULT_CONTEXT_MANAGE.summaryModel).toBeNull();
    expect(contextSettings({ manage: { summaryModel: { instanceId: " openrouter ", model: " qwen/qwen3.8-flash " } } }).summaryModel).toEqual({ instanceId: "openrouter", model: "qwen/qwen3.8-flash" });
    expect(contextSettings({ manage: { summaryModel: { instanceId: "openrouter", model: "" } } }).summaryModel).toBeNull();
    expect(contextSettings({ manage: { summaryModel: null } }).summaryModel).toBeNull();
  });

  it("reads a saved notes model separately and treats a damaged one as following the summary model", () => {
    expect(DEFAULT_CONTEXT_MANAGE.notesModel).toBeNull();
    expect(contextSettings({ manage: { notesModel: { instanceId: " smec-gateway ", model: " glm-5.3 " } } }).notesModel).toEqual({ instanceId: "smec-gateway", model: "glm-5.3" });
    expect(contextSettings({ manage: { notesModel: { instanceId: "smec-gateway", model: "" } } }).notesModel).toBeNull();
    expect(contextSettings({ manage: { notesModel: null } }).notesModel).toBeNull();
    const both = contextSettings({ manage: { summaryModel: { instanceId: "a", model: "m1" }, notesModel: { instanceId: "b", model: "m2" } } });
    expect(both.summaryModel).toEqual({ instanceId: "a", model: "m1" });
    expect(both.notesModel).toEqual({ instanceId: "b", model: "m2" });
  });

  it("falls back to the default for a non-numeric value and rounds integers", () => {
    const odd = contextSettings({ manage: { l2: { keepToolResults: 7.6, minBytes: 123.4 }, thrash: { cooldownMinutes: Number.NaN } } });
    expect(odd.l2.keepToolResults).toBe(8);
    expect(odd.l2.minBytes).toBe(123);
    expect(odd.thrash.cooldownMinutes).toBe(10);
  });
});

describe("manageContextSettings schema", () => {
  const schema = manageContextSettings.manage;

  it("accepts the documented shape", () => {
    const parsed = schema.parse({
      enabled: true,
      l2: { startFraction: 0.4, keepToolResults: 6, minBytes: 400 },
      retry: { shrinkOnLength: true },
      remind: { reminderTokens: 6_144, fallbackTokens: 16_384 },
      pin: { startFraction: 0.4, maxChars: 400 },
      thrash: { cooldownMinutes: 10 },
    });
    expect(parsed?.l2?.keepToolResults).toBe(6);
    expect(schema.parse(undefined)).toBeUndefined();
  });

  it("rejects unknown keys and out-of-range numbers", () => {
    expect(schema.safeParse({ extra: true }).success).toBe(false);
    expect(schema.safeParse({ l2: { startFraction: 0.01 } }).success).toBe(false);
    expect(schema.safeParse({ l2: { startFraction: 0.96 } }).success).toBe(false);
    expect(schema.safeParse({ l2: { keepToolResults: 1.5 } }).success).toBe(false);
    expect(schema.safeParse({ l2: { keepToolResults: 0 } }).success).toBe(false);
    expect(schema.safeParse({ l2: { minBytes: 100_001 } }).success).toBe(false);
    expect(schema.safeParse({ l2: { minBytes: 400, other: 1 } }).success).toBe(false);
    expect(schema.safeParse({ pin: { startFraction: 0.96 } }).success).toBe(false);
    expect(schema.safeParse({ pin: { maxChars: 49 } }).success).toBe(false);
    expect(schema.safeParse({ thrash: { cooldownMinutes: 0.5 } }).success).toBe(false);
    expect(schema.safeParse({ thrash: { cooldownMinutes: 121 } }).success).toBe(false);
    expect(schema.safeParse({ remind: { reminderTokens: -1 } }).success).toBe(false);
    expect(schema.safeParse({ enabled: "yes" }).success).toBe(false);
    expect(schema.safeParse({ retry: { shrinkOnLength: "no" } }).success).toBe(false);
  });

  it("accepts a summary model and rejects a half-filled or malformed one", () => {
    expect(schema.safeParse({ summaryModel: { instanceId: "openrouter", model: "qwen/qwen3.8-flash" } }).success).toBe(true);
    expect(schema.safeParse({ summaryModel: null }).success).toBe(true);
    expect(schema.safeParse({ summaryModel: { instanceId: "", model: "m" } }).success).toBe(false);
    expect(schema.safeParse({ summaryModel: { instanceId: "openrouter" } }).success).toBe(false);
    expect(schema.safeParse({ summaryModel: { instanceId: "openrouter", model: "--print" } }).success).toBe(false);
    expect(schema.safeParse({ summaryModel: { instanceId: "openrouter", model: "m", effort: "high" } }).success).toBe(false);
  });

  it("accepts a notes model and rejects a half-filled or malformed one", () => {
    expect(schema.safeParse({ notesModel: { instanceId: "smec-gateway", model: "GLM-5.3-SE" } }).success).toBe(true);
    expect(schema.safeParse({ notesModel: null }).success).toBe(true);
    expect(schema.safeParse({ notesModel: { instanceId: "smec-gateway", model: "" } }).success).toBe(false);
    expect(schema.safeParse({ notesModel: { model: "GLM-5.3-SE" } }).success).toBe(false);
    expect(schema.safeParse({ notesModel: { instanceId: "smec-gateway", model: "m", effort: "high" } }).success).toBe(false);
    expect(schema.safeParse({ summaryModel: { instanceId: "smec-gateway", model: "GLM-5.3-SE" }, notesModel: { instanceId: "smec-gateway", model: "qwen3.8-flash" } }).success).toBe(true);
  });

  it("allows pin.startFraction at 0 and the boundaries", () => {
    expect(schema.safeParse({ pin: { startFraction: 0 }, l2: { startFraction: 0.05, keepToolResults: 50, minBytes: 100_000 }, thrash: { cooldownMinutes: 120 } }).success).toBe(true);
    expect(schema.safeParse({ pin: { startFraction: 0.95, maxChars: 50 }, l2: { startFraction: 0.95 } }).success).toBe(true);
  });
});

describe("context management host", () => {
  it("registers and clears the driver seam", () => {
    expect(contextManagementHost()).toBeNull();
    const host = { settings: () => DEFAULT_CONTEXT_MANAGE, botIdOfThread: () => undefined, readSessionNote: () => null };
    setContextManagementHost(host);
    expect(contextManagementHost()).toBe(host);
    setContextManagementHost(null);
    expect(contextManagementHost()).toBeNull();
  });
});


describe("mergeContextConfig", () => {
  it("keeps sibling context keys and merges manage groups one level deep", () => {
    const base = { compactAt: 0.7, manage: { enabled: true, l2: { startFraction: 0.5, keepToolResults: 6 }, summaryModel: { instanceId: "openrouter", model: "m" } } };
    expect(mergeContextConfig(base, { manage: { l2: { keepToolResults: 3 } } })).toEqual({
      compactAt: 0.7,
      manage: { enabled: true, l2: { startFraction: 0.5, keepToolResults: 3 }, summaryModel: { instanceId: "openrouter", model: "m" } },
    });
    expect(mergeContextConfig(base, { compactAt: 0.6 })).toEqual({ ...base, compactAt: 0.6 });
  });

  it("clears the summary model with null and removes manage when set to null", () => {
    const base = { compactAt: 0.7, manage: { enabled: true, summaryModel: { instanceId: "openrouter", model: "m" } } };
    expect(mergeContextConfig(base, { manage: { summaryModel: null } })).toEqual({ compactAt: 0.7, manage: { enabled: true } });
    expect(mergeContextConfig(base, { manage: null })).toEqual({ compactAt: 0.7 });
    expect(mergeContextConfig(undefined, { manage: { enabled: false } })).toEqual({ manage: { enabled: false } });
  });
});
