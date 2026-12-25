import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../src/state.ts";
import { DeviceRegistry } from "../src/devices.ts";

const pair = (registry: DeviceRegistry, name = "iPhone") => {
  const { code } = registry.openPairing();
  const result = registry.redeem(code, name);
  if ("error" in result) throw new Error(`pairing failed: ${result.error}`);
  return result;
};

const savedDevices = (): Array<Record<string, unknown>> =>
  JSON.parse(readFileSync(join(DATA_DIR, "devices.json"), "utf8")).devices;

describe("the platform a device reports", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("is absent until a session reports an app", () => {
    const registry = new DeviceRegistry();
    const { device } = pair(registry);
    expect(device.lastPlatform).toBeUndefined();
    expect(registry.list()[0].lastPlatform).toBeUndefined();
  });

  it("is saved as the short label a badge reads, and survives a restart", () => {
    const registry = new DeviceRegistry();
    const { device } = pair(registry);
    expect(registry.notePlatform(device.id, "web-gateway/0.1.0")).toBe(true);
    expect(registry.list()[0].lastPlatform).toBe("web");
    expect(savedDevices()[0].lastPlatform).toBe("web");
    expect(new DeviceRegistry().list()[0].lastPlatform).toBe("web");
  });

  it("is not rewritten for the same label, so a reconnect loop does not rewrite devices.json", () => {
    const registry = new DeviceRegistry();
    const { device } = pair(registry);
    expect(registry.notePlatform(device.id, "desktop/1")).toBe(true);
    const first = readFileSync(join(DATA_DIR, "devices.json"), "utf8");
    expect(registry.notePlatform(device.id, "desktop/2.0.0")).toBe(false);
    expect(readFileSync(join(DATA_DIR, "devices.json"), "utf8")).toBe(first);
  });

  it("is kept when a later session reports nothing usable", () => {
    const registry = new DeviceRegistry();
    const { device } = pair(registry);
    registry.notePlatform(device.id, "ios/2.1");
    for (const junk of ["http://evil", "", "   ", 42, null, undefined, { app: "web-gateway/1" }]) {
      expect(registry.notePlatform(device.id, junk)).toBe(false);
    }
    expect(registry.list()[0].lastPlatform).toBe("ios");
    expect(savedDevices()[0].lastPlatform).toBe("ios");
  });

  it("ignores a device that is not paired", () => {
    const registry = new DeviceRegistry();
    pair(registry);
    expect(registry.notePlatform("not-a-device", "web-gateway/1")).toBe(false);
  });

  it("drops a stored platform it does not recognise", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(
      join(DATA_DIR, "devices.json"),
      JSON.stringify({
        devices: [
          { id: "a", tokenHash: "b".repeat(64), name: "Hand edited", lastPlatform: "web-gateway/<script>" },
          { id: "c", tokenHash: "d".repeat(64), name: "Old", lastPlatform: "web" },
        ],
      }),
    );
    const list = new DeviceRegistry().list();
    expect(list[0].lastPlatform).toBeUndefined();
    expect(list[1].lastPlatform).toBe("web");
  });
});
