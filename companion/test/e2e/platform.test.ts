import { describe, expect, it } from "vitest";

import { APP_MAX_CHARS, classifyApp, platformLabel, sanitizeApp } from "../../src/e2e/platform.ts";

describe("payload1.app classification", () => {
  const cases: [string, string][] = [
    ["web-gateway/0.1.0", "web-gateway"],
    ["web-gateway/12.0.0-rc.1", "web-gateway"],
    ["desktop/1", "desktop"],
    ["ios/2.4", "ios"],
    ["android/2.4.0", "android"],
  ];

  it("recognises the families the host knows, and nothing else", () => {
    for (const [app, platform] of cases) expect(classifyApp(app)).toBe(platform);
    for (const app of ["", "iphone", "iOS/1", "Web-Gateway/1", "webgateway/1", "vector/1", "web-gateway", "/1"]) {
      expect(classifyApp(app)).toBe("unknown");
    }
  });

  it("refuses what is not a bounded printable string", () => {
    expect(classifyApp(undefined)).toBe("unknown");
    expect(classifyApp(null)).toBe("unknown");
    expect(classifyApp(42)).toBe("unknown");
    expect(classifyApp({ app: "ios/1" })).toBe("unknown");
    expect(classifyApp("ios/1\u0000")).toBe("unknown");
    expect(classifyApp("ios/1\n")).toBe("unknown");
    expect(classifyApp("web-gateway/<script>")).toBe("unknown");
    expect(classifyApp(`web-gateway/${"1".repeat(APP_MAX_CHARS - 11)}`)).toBe("unknown");
  });

  it("keeps a safe value for controlled display and drops the rest", () => {
    expect(sanitizeApp("web-gateway/0.1.0")).toBe("web-gateway/0.1.0");
    expect(sanitizeApp("some new client/3")).toBe("some new client/3");
    expect(sanitizeApp("line\nbreak")).toBeNull();
    expect(sanitizeApp("x".repeat(APP_MAX_CHARS + 1))).toBeNull();
  });

  it("maps a platform to a stable token, not to a sentence", () => {
    expect(platformLabel("web-gateway/0.1.0")).toBe("web");
    expect(platformLabel("desktop/1")).toBe("desktop");
    expect(platformLabel("nonsense")).toBe("unknown");
  });
});
