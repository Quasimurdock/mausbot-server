import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_GATEWAY_APP, parseProvisionArgs, provisionDevice } from "../../src/gateway/provision.ts";

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-prov-"));
  mkdirSync(dir, { recursive: true });
  return join(dir, "devices.json");
};

const read = (file: string) => JSON.parse(readFileSync(file, "utf8")).devices as Array<Record<string, unknown>>;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("provisionDevice", () => {
  it("mints a token that is never stored, and a record that names the platform for a badge", () => {
    const file = scratch();
    const outcome = provisionDevice({ name: "Chrome on the laptop", file });
    if (!outcome.ok) throw new Error(outcome.error);
    const [stored] = read(file);
    expect(stored.tokenHash).toBe(sha256(outcome.device.token));
    expect(readFileSync(file, "utf8")).not.toContain(outcome.device.token);
    expect(stored.lastPlatform).toBe("web");
    expect(stored.name).toBe("Chrome on the laptop");
    // Same starting grants as a paired phone: the owner enables what it may do.
    expect(stored.cloudDesktopAccess).toBe(false);
    expect(stored.browserControlAccess).toBe(false);
    expect(stored.routes).toBe("any");
  });

  it("keeps existing devices and their fields it does not understand", () => {
    const file = scratch();
    writeFileSync(file, JSON.stringify({ devices: [{ id: "keep", tokenHash: "a".repeat(64), extra: "untouched" }] }));
    const outcome = provisionDevice({ name: "Gateway", file, routes: "local", now: 1_700_000_000_000 });
    if (!outcome.ok) throw new Error(outcome.error);
    const devices = read(file);
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({ id: "keep", extra: "untouched" });
    expect(devices[1]).toMatchObject({ routes: "local", createdAt: 1_700_000_000_000 });
  });

  it("says nothing about a platform when the app it was given is not one we know", () => {
    const file = scratch();
    const outcome = provisionDevice({ name: "Thing", app: "curl", file });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(read(file)[0].lastPlatform).toBeUndefined();
    expect(outcome.device.lastPlatform).toBeUndefined();
  });

  it("refuses a file it cannot read as a device list, and leaves it alone", () => {
    const file = scratch();
    writeFileSync(file, "{\"devices\": ");
    const outcome = provisionDevice({ name: "Gateway", file });
    expect(outcome.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{\"devices\": ");
  });

  it("refuses to grow a full fleet", () => {
    const file = scratch();
    writeFileSync(file, JSON.stringify({ devices: Array.from({ length: 20 }, (_, index) => ({ id: `d${index}`, tokenHash: "a".repeat(64) })) }));
    const outcome = provisionDevice({ name: "Gateway", file });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("20");
    expect(read(file)).toHaveLength(20);
  });
});

describe("parseProvisionArgs", () => {
  it("reads a name, an app, routes and a file, in both flag forms", () => {
    expect(parseProvisionArgs(["--name", "Chrome", "--app=web-gateway/2", "--routes", "local", "--file", "x.json"])).toEqual({
      name: "Chrome",
      app: "web-gateway/2",
      routes: "local",
      file: "x.json",
    });
  });

  it("refuses what it cannot act on", () => {
    expect(parseProvisionArgs([])).toHaveProperty("error");
    expect(parseProvisionArgs(["--nmae", "x"])).toHaveProperty("error");
    expect(parseProvisionArgs(["--name"])).toHaveProperty("error");
    expect(parseProvisionArgs(["--name", "a", "--name", "b"])).toHaveProperty("error");
    expect(parseProvisionArgs(["--name", "a", "--routes", "somewhere"])).toHaveProperty("error");
    expect(parseProvisionArgs(["stray"])).toHaveProperty("error");
  });

  it("defaults the app a gateway reports", () => {
    expect(parseProvisionArgs(["--name", "Chrome"])).toEqual({ name: "Chrome" });
    expect(DEFAULT_GATEWAY_APP.startsWith("web-gateway/")).toBe(true);
  });
});
