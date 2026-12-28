// GW-702: size-capped log rotation on a throwaway directory, so a noisy identity cannot fill the host disk.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_LOG_ROTATION } from "../../src/gateway/limits.ts";
import { RotatingLog } from "../../src/gateway/log-rotate.ts";

let dir: string;
let file: string;
const open: RotatingLog[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-gw-limits-log-"));
  file = join(dir, "gateway.log");
});

afterEach(() => {
  for (const log of open.splice(0)) log.close();
  rmSync(dir, { recursive: true, force: true });
});

const track = (log: RotatingLog): RotatingLog => {
  open.push(log);
  return log;
};

/** Exactly 40 UTF-8 bytes per record. */
const record = (index: number): string => `${String(index).padStart(2, "0")} ${"x".repeat(36)}\n`;

describe("RotatingLog", () => {
  it("writes below the threshold without rotating", () => {
    const log = track(new RotatingLog({ file, maxBytes: 100, keep: 3 }));
    log.write(record(0));
    log.write(record(1));
    expect(log.size).toBe(80);
    expect(log.files()).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe(`${record(0)}${record(1)}`);
  });

  it("rotates at the size threshold and keeps only the newest `keep` files", () => {
    const log = track(new RotatingLog({ file, maxBytes: 100, keep: 3 }));
    for (let index = 0; index < 10; index += 1) log.write(record(index));
    expect(log.files()).toEqual([file, `${file}.1`, `${file}.2`]);
    expect(readdirSync(dir).sort()).toEqual(["gateway.log", "gateway.log.1", "gateway.log.2"]);
    for (const path of log.files()) expect(readFileSync(path).length).toBeLessThanOrEqual(100);

    expect(readFileSync(file, "utf8")).toBe(`${record(8)}${record(9)}`);
    expect(readFileSync(`${file}.1`, "utf8")).toBe(`${record(6)}${record(7)}`);
    expect(readFileSync(`${file}.2`, "utf8")).toBe(`${record(4)}${record(5)}`);
    const all = log.files().map((path) => readFileSync(path, "utf8")).join("");
    for (let index = 0; index < 4; index += 1) expect(all).not.toContain(record(index));
  });

  it("never splits an oversized record and rotates before the next write", () => {
    const log = track(new RotatingLog({ file, maxBytes: 50, keep: 2 }));
    const oversized = `${"A".repeat(120)}\n`;
    log.write(oversized);
    expect(log.size).toBe(121);
    log.write("B\n");
    expect(readFileSync(`${file}.1`, "utf8")).toBe(oversized);
    expect(readFileSync(file, "utf8")).toBe("B\n");
    expect(log.files()).toEqual([file, `${file}.1`]);
  });

  it("replaces the live file when keep is 1", () => {
    const log = track(new RotatingLog({ file, maxBytes: 20, keep: 1 }));
    log.write("first-record\n");
    log.write("second-record\n");
    expect(log.files()).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("second-record\n");
  });

  it("accounts for an existing file when it opens", () => {
    writeFileSync(file, "x".repeat(90));
    const log = track(new RotatingLog({ file, maxBytes: 100, keep: 3 }));
    expect(log.size).toBe(90);
    log.write("y".repeat(20));
    expect(readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(90));
    expect(readFileSync(file, "utf8")).toBe("y".repeat(20));
  });

  it("uses DEFAULT_LOG_ROTATION when options omit the thresholds", () => {
    const log = track(new RotatingLog({ file: join(dir, "nested", "dir", "gateway.log") }));
    expect(log.maxBytes).toBe(DEFAULT_LOG_ROTATION.maxBytes);
    expect(log.keep).toBe(DEFAULT_LOG_ROTATION.keep);
    log.write("one-line\n");
    expect(readFileSync(log.file, "utf8")).toBe("one-line\n");
  });

  it("refuses to write after close", () => {
    const log = track(new RotatingLog({ file, maxBytes: 100 }));
    log.close();
    expect(() => log.write("late\n")).toThrow(/closed/);
  });

  it("refuses options it cannot honour", () => {
    expect(() => new RotatingLog({ file, maxBytes: 0 })).toThrow(/maxBytes/);
    expect(() => new RotatingLog({ file, maxBytes: 1.5 })).toThrow(/maxBytes/);
    expect(() => new RotatingLog({ file, keep: 0 })).toThrow(/keep/);
    expect(() => new RotatingLog({ file: "" })).toThrow(/file path/);
  });
});