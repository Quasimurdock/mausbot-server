import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DeviceRegistry, MAX_DEVICES } from "../../src/devices.ts";
import {
  DEFAULT_GATEWAY_APP,
  MAX_DEVICES_CEILING,
  parseProvisionArgs,
  parseProvisionCommand,
  provisionDevice,
  runProvisionCli,
} from "../../src/gateway/provision.ts";
import { DATA_DIR } from "../../src/state.ts";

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

  it("starts a web device with desktop and browser-control grants off in both the file and the reply", () => {
    const file = scratch();
    const outcome = provisionDevice({ name: "Web identity", file });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.device.cloudDesktopAccess).toBe(false);
    expect(outcome.device.browserControlAccess).toBe(false);
    expect(read(file)[0]).toMatchObject({ cloudDesktopAccess: false, browserControlAccess: false });
    expect(read(file)[0]).not.toHaveProperty("e2eAt");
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

  it("lets an operator raise the fleet cap explicitly, keeping the existing records exactly as they were", () => {
    const file = scratch();
    const fleet = Array.from({ length: MAX_DEVICES }, (_, index) => ({
      id: `d${index}`,
      tokenHash: "a".repeat(64),
      name: `Phone ${index}`,
    }));
    writeFileSync(file, JSON.stringify({ devices: fleet }));
    const outcome = provisionDevice({ name: "Gateway", file, maxDevices: MAX_DEVICES + 1 });
    if (!outcome.ok) throw new Error(outcome.error);
    const devices = read(file);
    expect(devices).toHaveLength(MAX_DEVICES + 1);
    expect(devices.slice(0, MAX_DEVICES)).toEqual(fleet);
    expect(devices[MAX_DEVICES]).toMatchObject({ name: "Gateway", lastPlatform: "web" });
    const full = provisionDevice({ name: "Another", file, maxDevices: MAX_DEVICES + 1 });
    expect(full).toEqual({ ok: false, error: `already ${MAX_DEVICES + 1} devices; remove one before provisioning another` });
  });

  it("refuses a fleet cap outside 1..MAX_DEVICES_CEILING and writes nothing", () => {
    const file = scratch();
    writeFileSync(file, JSON.stringify({ devices: [] }));
    const before = readFileSync(file, "utf8");
    for (const maxDevices of [0, -1, 1.5, Number.NaN, MAX_DEVICES_CEILING + 1]) {
      expect(provisionDevice({ name: "Gateway", file, maxDevices })).toEqual({
        ok: false,
        error: `maxDevices must be an integer between 1 and ${MAX_DEVICES_CEILING}`,
      });
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("a provisioned web device in the sidecar's registry", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("loads with no grants, and only an explicit administrator action turns one on", () => {
    const file = join(DATA_DIR, "devices.json");
    const outcome = provisionDevice({ name: "Chrome on the laptop", file });
    if (!outcome.ok) throw new Error(outcome.error);
    const registry = new DeviceRegistry();
    const [listed] = registry.list();
    expect(listed.id).toBe(outcome.device.id);
    expect(listed.lastPlatform).toBe("web");
    expect(listed.cloudDesktopAccess).toBe(false);
    expect(listed.browserControlAccess).toBe(false);

    expect(registry.setCloudDesktopAccess(listed.id, true)).toBe(true);
    const saved = new DeviceRegistry().list()[0];
    expect(saved.cloudDesktopAccess).toBe(true);
    expect(saved.browserControlAccess).toBe(false);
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

  it("accepts an explicit fleet cap and refuses one outside the ceiling", () => {
    expect(parseProvisionArgs(["--name", "Chrome", "--max-devices", "30"])).toEqual({ name: "Chrome", maxDevices: 30 });
    expect(parseProvisionArgs(["--name", "Chrome", "--max-devices=1"])).toEqual({ name: "Chrome", maxDevices: 1 });
    expect(parseProvisionArgs(["--name", "Chrome", "--max-devices", String(MAX_DEVICES_CEILING)])).toEqual({
      name: "Chrome",
      maxDevices: MAX_DEVICES_CEILING,
    });
    for (const bad of ["0", "-1", "1.5", "many", String(MAX_DEVICES_CEILING + 1)]) {
      expect(parseProvisionArgs(["--name", "Chrome", "--max-devices", bad])).toHaveProperty("error");
    }
  });
});

describe("parseProvisionCommand", () => {
  it("treats flags without a subcommand as provisioning, exactly as before", () => {
    expect(parseProvisionCommand(["--name", "Chrome", "--routes", "local"])).toEqual({
      command: "provision",
      request: { name: "Chrome", routes: "local" },
    });
  });

  it("routes revoke and rotate subcommands and refuses a missing or unknown target", () => {
    expect(parseProvisionCommand(["revoke", "--id", "abc"])).toEqual({ command: "revoke", request: { id: "abc" } });
    expect(parseProvisionCommand(["revoke", "--name=Chrome", "--file", "x.json"])).toEqual({
      command: "revoke",
      request: { name: "Chrome", file: "x.json" },
    });
    expect(parseProvisionCommand(["rotate", "--id=abc", "--file", "x.json"])).toEqual({
      command: "rotate",
      request: { id: "abc", file: "x.json" },
    });
    expect(parseProvisionCommand(["revoke"])).toHaveProperty("error");
    expect(parseProvisionCommand(["revoke", "--id", "a", "--name", "b"])).toHaveProperty("error");
    expect(parseProvisionCommand(["revoke", "--routes", "any"])).toHaveProperty("error");
    expect(parseProvisionCommand(["revoke", "stray"])).toHaveProperty("error");
    expect(parseProvisionCommand(["rotate"])).toHaveProperty("error");
    expect(parseProvisionCommand(["rotate", "--name", "Chrome"])).toHaveProperty("error");
  });
});

describe("runProvisionCli", () => {
  it("writes one JSON result to stdout and names the device, never the token, on stderr", () => {
    const file = scratch();
    const out: string[] = [];
    const err: string[] = [];
    const code = runProvisionCli(["--name", "Chrome", "--file", file], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const result = JSON.parse(out[0]) as { id: string; name: string; token: string };
    expect(result.name).toBe("Chrome");
    expect(result.token.startsWith("omb_")).toBe(true);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(result.id);
    expect(err.join("\n")).not.toContain(result.token);
  });

  it("returns 2 for arguments it cannot act on and 1 when the cap refuses the device", () => {
    const file = scratch();
    writeFileSync(file, JSON.stringify({ devices: [{ id: "d0", tokenHash: "a".repeat(64) }] }));
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };
    expect(runProvisionCli(["--name", "Chrome", "--file", file, "--max-devices", "1"], io)).toBe(1);
    expect(err.join("\n")).toContain("already 1 devices");
    expect(out).toEqual([]);
    expect(runProvisionCli(["--file", file], io)).toBe(2);
    expect(runProvisionCli([], io)).toBe(2);
  });
});
