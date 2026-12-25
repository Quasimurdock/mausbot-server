import { describe, expect, it } from "vitest";
import { contextThresholds, nextThreshold, percentOf, toneForThresholds } from "./thresholds.ts";

describe("contextThresholds", () => {
  it("places the six lines from the window size when nothing has been compacted yet", () => {
    const lines = contextThresholds({ tokens: 214_331, window: 409_600, compactAt: 0.75 });
    expect(lines).toEqual({ floor: 35_000, quiet: 204_800, steer: 266_240, hard: 307_200, reactive: 393_216, overflow: 393_216 });
  });

  it("starts the ladder from the occupancy right after the last compaction", () => {
    const lines = contextThresholds({ tokens: 300_000, window: 409_600, lastCompactTokens: 200_000 });
    expect(lines.floor).toBe(235_000);
    expect(lines.quiet).toBe(270_000);
    expect(lines.steer).toBe(330_000);
    expect(lines.hard).toBe(307_200);
  });

  it("ignores a last-compaction reading at or above the current occupancy", () => {
    const fresh = contextThresholds({ tokens: 120_000, window: 409_600 });
    const stale = contextThresholds({ tokens: 120_000, window: 409_600, lastCompactTokens: 200_000 });
    expect(stale).toEqual(fresh);
  });

  it("takes compactAt as a fraction of the window or as an absolute token count, never above 90%", () => {
    expect(contextThresholds({ tokens: 1, window: 200_000 }).hard).toBe(150_000);
    expect(contextThresholds({ tokens: 1, window: 200_000, compactAt: 0.6 }).hard).toBe(120_000);
    expect(contextThresholds({ tokens: 1, window: 200_000, compactAt: 140_000 }).hard).toBe(140_000);
    expect(contextThresholds({ tokens: 1, window: 200_000, compactAt: 0.99 }).hard).toBe(180_000);
  });

  it("leaves room for the reply at the overflow line", () => {
    expect(contextThresholds({ tokens: 1, window: 100_000, maxOutputTokens: 8_000 }).overflow).toBe(92_000);
    expect(contextThresholds({ tokens: 1, window: 10_000 }).reactive).toBe(0);
  });
});

describe("nextThreshold", () => {
  const lines = { floor: 35_000, quiet: 204_800, steer: 266_240, hard: 307_200, reactive: 393_216, overflow: 393_216 };

  it("points at the nearest line above the reading, with what happens there", () => {
    expect(nextThreshold(100_000, lines)).toEqual({ line: "quiet", tokensAway: 104_800, action: "idle-compact" });
    expect(nextThreshold(214_331, lines)).toEqual({ line: "steer", tokensAway: 51_909, action: "steer-hint" });
    expect(nextThreshold(300_000, lines)).toEqual({ line: "hard", tokensAway: 7_200, action: "pre-turn-compact" });
    expect(nextThreshold(350_000, lines)).toEqual({ line: "reactive", tokensAway: 43_216, action: "final-turn" });
  });

  it("returns null once the request is about to overflow", () => {
    expect(nextThreshold(393_216, lines)).toBeNull();
    expect(nextThreshold(409_600, lines)).toBeNull();
  });

  it("treats being exactly on a line as past it", () => {
    expect(nextThreshold(204_800, lines)?.line).toBe("steer");
  });
});

describe("percentOf", () => {
  it("rounds to one decimal", () => {
    expect(percentOf(214_331, 409_600)).toBe(52.3);
    expect(percentOf(0, 409_600)).toBe(0);
    expect(percentOf(100, 409_600)).toBe(0);
  });

  it("clamps runaway readings and gives up without a window", () => {
    expect(percentOf(10_000_000, 409_600)).toBe(999);
    expect(percentOf(100, 0)).toBeNull();
    expect(percentOf(100, -1)).toBeNull();
    expect(percentOf(Number.NaN, 100)).toBeNull();
  });
});

describe("toneForThresholds", () => {
  const lines = { steer: 266_240, hard: 307_200 };

  it("stays quiet below steer, warns from steer and turns danger at hard", () => {
    expect(toneForThresholds(0, lines)).toBe("quiet");
    expect(toneForThresholds(266_239, lines)).toBe("quiet");
    expect(toneForThresholds(266_240, lines)).toBe("warning");
    expect(toneForThresholds(307_199, lines)).toBe("warning");
    expect(toneForThresholds(307_200, lines)).toBe("danger");
  });
});
