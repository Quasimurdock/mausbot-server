import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { LoopbackOriginBridge, type BridgeSession } from "../../src/gateway/bridge.ts";
import { CONFIG_ERROR, ConfigError, readInjectedConfigFile, type ConfigFileStat } from "../../src/gateway/config.ts";
import {
  EnrollmentInjectionError,
  EnrollmentInjector,
  GATEWAY_CONFIG_PATH,
  injectEnrollmentBundle,
  startGatewayInSandbox,
  type EnrollmentBundle,
} from "../../src/gateway/inject.ts";
import { runGateway } from "../../src/gateway/main.ts";
import type { CommandResult, CommandRunner } from "../../src/gateway/microsandbox.ts";

function transportPublicKey(): Uint8Array {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return new Uint8Array(spki.subarray(spki.length - 65));
}

function fakeBundle(over: Partial<EnrollmentBundle> = {}): EnrollmentBundle {
  return {
    v: 1,
    identityId: "id-alice",
    deviceId: "dev_alice",
    hostUrl: "ws://127.0.0.1:1/v1/e2e",
    remoteStatic: Buffer.from(transportPublicKey()).toString("base64url"),
    psk: randomBytes(32).toString("base64url"),
    app: "web-gateway/0.1.0",
    token: "omb_gw402_fake_token_never_leak",
    ...over,
  };
}

function forbiddenForms(bundle: EnrollmentBundle): string[] {
  const pskText = String(bundle.psk);
  const pskBytes = Buffer.from(pskText, "base64url");
  const remoteText = String(bundle.remoteStatic);
  const tokenText = typeof bundle.token === "string" ? bundle.token : "";
  return [
    pskText,
    pskBytes.toString("base64"),
    pskBytes.toString("hex"),
    remoteText,
    Buffer.from(remoteText, "utf8").toString("hex"),
    ...(tokenText.length > 0 ? [tokenText] : []),
    "omb_",
  ];
}

function expectSecretFree(text: string, bundle: EnrollmentBundle): void {
  for (const form of forbiddenForms(bundle)) expect(text).not.toContain(form);
}

interface RunnerCall {
  readonly argv: string[];
  readonly timeoutMs: number;
}

function fakeRunner(
  handler: (argv: readonly string[], timeoutMs: number) => CommandResult | Promise<CommandResult> = () => ({
    code: 0,
    stdout: "",
    stderr: "",
  }),
): CommandRunner & { calls: RunnerCall[] } {
  const calls: RunnerCall[] = [];
  return {
    calls,
    async run(argv, timeoutMs) {
      calls.push({ argv: [...argv], timeoutMs });
      return handler(argv, timeoutMs);
    },
  };
}

const scratch: string[] = [];

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-inject-test-"));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function failure(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

async function injectionFailure(run: () => Promise<unknown>): Promise<EnrollmentInjectionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof EnrollmentInjectionError) return error;
    throw error;
  }
  throw new Error("expected an EnrollmentInjectionError");
}

describe("enrollment injection", () => {
  it("sends the bundle only through a 0600 host temp file, then fixes guest owner and mode as root", async () => {
    const bundle = fakeBundle();
    const tempRoot = scratchDir();
    let copiedPath = "";
    let copiedText = "";
    let copiedMode = 0;
    const runner = fakeRunner((argv) => {
      if (argv[0] === "copy") {
        copiedPath = argv[1];
        copiedText = readFileSync(argv[1], "utf8");
        copiedMode = statSync(argv[1]).mode & 0o777;
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    const result = await injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, tempRoot });

    expect(result.configPath).toBe(GATEWAY_CONFIG_PATH);
    expect(copiedPath.startsWith(result.tempDirectory)).toBe(true);
    expect(JSON.parse(copiedText)).toEqual(bundle);
    if (process.platform !== "win32") expect(copiedMode).toBe(0o600);
    expect(existsSync(result.tempDirectory)).toBe(false);
    expect(existsSync(copiedPath)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(runner.calls.map((call) => call.argv)).toEqual([
      ["copy", copiedPath, `omb-gw-test:${GATEWAY_CONFIG_PATH}`],
      ["exec", "-u", "0", "omb-gw-test", "--", "chown", "node:node", GATEWAY_CONFIG_PATH],
      ["exec", "-u", "0", "omb-gw-test", "--", "chmod", "0600", GATEWAY_CONFIG_PATH],
    ]);
    expect(result.commands).toEqual(runner.calls.map((call) => call.argv));
    const argvText = JSON.stringify(runner.calls.map((call) => call.argv));
    expectSecretFree(argvText, bundle);
    expect(argvText).not.toContain('"psk"');
    expect(argvText).not.toContain('"remoteStatic"');
  });

  it("accepts an explicit sandbox user for ownership and process launch", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 0, stdout: "job_1\n", stderr: "" }));
    await injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, sandboxUser: "1000", tempRoot: scratchDir() });
    const started = await startGatewayInSandbox({ sandboxName: "omb-gw-test", runner, sandboxUser: "1000" });

    expect(runner.calls[1].argv).toEqual([
      "exec",
      "-u",
      "0",
      "omb-gw-test",
      "--",
      "chown",
      "1000:1000",
      GATEWAY_CONFIG_PATH,
    ]);
    expect(started.jobId).toBe("job_1");
    expect(started.commands).toEqual([
      [
        "exec",
        "-d",
        "-u",
        "1000",
        "-e",
        `OMB_GATEWAY_CONFIG_FILE=${GATEWAY_CONFIG_PATH}`,
        "omb-gw-test",
        "--",
        "node",
        "/app/companion/src/gateway/main.ts",
      ],
    ]);
    expectSecretFree(JSON.stringify(runner.calls.map((call) => call.argv)), bundle);
  });

  it("starts the gateway detached with only the config path in its environment", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 0, stdout: "job_deadbeef\n", stderr: "" }));
    const started = await startGatewayInSandbox({ sandboxName: "omb-gw-test", runner });

    expect(started.jobId).toBe("job_deadbeef");
    expect(started.commands).toEqual([
      [
        "exec",
        "-d",
        "-u",
        "node",
        "-e",
        `OMB_GATEWAY_CONFIG_FILE=${GATEWAY_CONFIG_PATH}`,
        "omb-gw-test",
        "--",
        "node",
        "/app/companion/src/gateway/main.ts",
      ],
    ]);
    const argvText = JSON.stringify(started.commands);
    expectSecretFree(argvText, bundle);
    expect(argvText).not.toContain("psk");
    expect(argvText).not.toContain("remoteStatic");
  });

  it("reports a copy failure by stage without leaking the bundle and removes the host temp file", async () => {
    const bundle = fakeBundle();
    const tempRoot = scratchDir();
    const runner = fakeRunner((argv) => {
      if (argv[0] === "copy") return { code: 1, stdout: "", stderr: "error: sandbox not found\n" };
      return { code: 0, stdout: "", stderr: "" };
    });

    const error = await injectionFailure(() =>
      injectEnrollmentBundle({ sandboxName: "omb-gw-missing", bundle, runner, tempRoot }),
    );

    expect(error.stage).toBe("copy");
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("sandbox not found");
    expectSecretFree(error.message, bundle);
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(runner.calls.map((call) => call.argv[0])).toEqual(["copy", "exec"]);
    expect(runner.calls[1].argv).toEqual(["exec", "-u", "0", "omb-gw-missing", "--", "rm", "-f", GATEWAY_CONFIG_PATH]);
  });

  it("cleans up the guest file and keeps the bundle out of the error when chmod fails", async () => {
    const bundle = fakeBundle();
    const tempRoot = scratchDir();
    const runner = fakeRunner((argv) => {
      if (argv.includes("chmod")) return { code: 1, stdout: "", stderr: "chmod: Operation not permitted\n" };
      return { code: 0, stdout: "", stderr: "" };
    });

    const error = await injectionFailure(() =>
      injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, tempRoot }),
    );

    expect(error.stage).toBe("chmod");
    expectSecretFree(error.message, bundle);
    expect(runner.calls.map((call) => call.argv[0])).toEqual(["copy", "exec", "exec", "exec"]);
    expect(runner.calls[3].argv).toEqual(["exec", "-u", "0", "omb-gw-test", "--", "rm", "-f", GATEWAY_CONFIG_PATH]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("turns an unavailable msb binary into a secret-free error", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 127, stdout: "", stderr: "", spawnError: "spawn msb ENOENT" }));
    const error = await injectionFailure(() =>
      injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, tempRoot: scratchDir() }),
    );
    expect(error.stage).toBe("copy");
    expect(error.message).toContain("msb unavailable");
    expectSecretFree(error.message, bundle);
  });

  it("surfaces a start failure with a stable stage and no secret", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 1, stdout: "", stderr: "error: sandbox is not running\n" }));
    const error = await injectionFailure(() => startGatewayInSandbox({ sandboxName: "omb-gw-test", runner }));
    expect(error.stage).toBe("start");
    expect(error.message).toContain("sandbox is not running");
    expectSecretFree(error.message, bundle);
  });

  it("writes a fresh host temp file on every injection, as a sandbox restart requires", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 0, stdout: "", stderr: "" }));
    const tempRoot = scratchDir();

    const first = await injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, tempRoot });
    const second = await injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, tempRoot });

    expect(second.tempDirectory).not.toBe(first.tempDirectory);
    expect(runner.calls.filter((call) => call.argv[0] === "copy")).toHaveLength(2);
    expect(runner.calls.filter((call) => call.argv.includes("chmod"))).toHaveLength(2);
    expect(existsSync(first.tempDirectory)).toBe(false);
    expect(existsSync(second.tempDirectory)).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([]);
    expectSecretFree(JSON.stringify(runner.calls.map((call) => call.argv)), bundle);
  });

  it("rejects unsafe names, paths, users and non-object bundles before spawning msb", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner();
    const cases: Array<() => Promise<unknown>> = [
      () => injectEnrollmentBundle({ sandboxName: "-rf", bundle, runner }),
      () => injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, configPath: "relative.json" }),
      () => injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, configPath: "/run/../etc/passwd" }),
      () => injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle, runner, sandboxUser: "node;rm -rf /" }),
      () => injectEnrollmentBundle({ sandboxName: "omb-gw-test", bundle: null as unknown as EnrollmentBundle, runner }),
    ];
    for (const run of cases) {
      const error = await injectionFailure(run);
      expect(error.stage).toBe("input");
      expectSecretFree(error.message, bundle);
    }
    expect(runner.calls).toHaveLength(0);
  });

  it("injects and starts through EnrollmentInjector", async () => {
    const bundle = fakeBundle();
    const runner = fakeRunner(() => ({ code: 0, stdout: "job_1\n", stderr: "" }));
    const injector = new EnrollmentInjector({ runner, tempRoot: scratchDir() });
    const out = await injector.injectAndStart({ sandboxName: "omb-gw-test", bundle });
    expect(out.injection.sandboxName).toBe("omb-gw-test");
    expect(out.start.jobId).toBe("job_1");
    expect(runner.calls.filter((call) => call.argv[0] === "copy")).toHaveLength(1);
    expect(runner.calls.filter((call) => call.argv.includes("-d"))).toHaveLength(1);
    expectSecretFree(JSON.stringify(runner.calls.map((call) => call.argv)), bundle);
  });
});

describe("bridge session secrets", () => {
  it("issues a fresh random loopback secret for every session", async () => {
    const session: BridgeSession = {
      openStream: () => {
        throw new Error("not used");
      },
      closed: new Promise<number>(() => {}),
    };
    const first = new LoopbackOriginBridge();
    const second = new LoopbackOriginBridge();
    const a = await first.start(session);
    const b = await second.start(session);
    try {
      expect(a.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(b.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(a.secret).not.toBe(b.secret);
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("injected config file gate", () => {
  const statOf = (over: Partial<ConfigFileStat> & { file?: boolean; link?: boolean } = {}): ConfigFileStat => ({
    isFile: () => over.file ?? true,
    isSymbolicLink: () => over.link ?? false,
    uid: over.uid ?? 1000,
    mode: over.mode ?? 0o600,
  });

  it("accepts owner-only modes and rejects group or other bits and foreign owners on POSIX", () => {
    const bundle = fakeBundle();
    const dir = scratchDir();
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(bundle));
    const access = { platform: "linux", uid: 1000, stat: () => statOf({ mode: 0o600, uid: 1000 }) };
    expect(JSON.parse(readInjectedConfigFile(file, access))).toEqual(bundle);

    for (const bad of [
      { mode: 0o644, uid: 1000 },
      { mode: 0o640, uid: 1000 },
      { mode: 0o604, uid: 1000 },
      { mode: 0o600, uid: 1001 },
    ]) {
      const error = failure(() => readInjectedConfigFile(file, { platform: "linux", uid: 1000, stat: () => statOf(bad) }));
      expect(error).toBeInstanceOf(ConfigError);
      expect(error.code).toBe(CONFIG_ERROR.permissions);
      expect(error.field).toBe("OMB_GATEWAY_CONFIG_FILE");
      expect(error.message).not.toContain(String(bundle.psk));
      expect(error.message).not.toContain(file);
    }

    const windows = readInjectedConfigFile(file, {
      platform: "win32",
      uid: 1000,
      stat: () => statOf({ mode: 0o644, uid: 1001 }),
    });
    expect(JSON.parse(windows)).toEqual(bundle);
  });

  it("refuses a symlink, a directory, and an unreadable path as config_source", () => {
    const link = failure(() => readInjectedConfigFile("/x", { platform: "linux", uid: 1000, stat: () => statOf({ link: true }) }));
    expect(link.code).toBe(CONFIG_ERROR.source);
    const dir = failure(() => readInjectedConfigFile("/x", { platform: "linux", uid: 1000, stat: () => statOf({ file: false }) }));
    expect(dir.code).toBe(CONFIG_ERROR.source);
    const missing = failure(() =>
      readInjectedConfigFile("/x", {
        platform: "linux",
        uid: 1000,
        stat: () => {
          throw new Error("ENOENT");
        },
      }),
    );
    expect(missing.code).toBe(CONFIG_ERROR.source);
  });

  it("starts from a private config file and unlinks it after validation", async () => {
    const bundle = fakeBundle({ edge: { host: "127.0.0.1", port: 0 }, health: { host: "127.0.0.1", port: 0 } });
    const dir = scratchDir();
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(file, 0o600);
    const events: Record<string, unknown>[] = [];
    const running = await runGateway({ OMB_GATEWAY_CONFIG_FILE: file }, (event, fields = {}) => events.push({ event, ...fields }));
    try {
      expect(existsSync(file)).toBe(false);
      expect(events.some((entry) => entry.event === "gateway_started")).toBe(true);
      const logged = JSON.stringify(events);
      expectSecretFree(logged, bundle);
    } finally {
      await running.stop();
    }
  });

  it("keeps starting when unlink fails and logs only a warning event without the path", async () => {
    const bundle = fakeBundle({ edge: { host: "127.0.0.1", port: 0 }, health: { host: "127.0.0.1", port: 0 } });
    const dir = scratchDir();
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(file, 0o600);
    const events: Record<string, unknown>[] = [];
    const running = await runGateway(
      { OMB_GATEWAY_CONFIG_FILE: file },
      (event, fields = {}) => events.push({ event, ...fields }),
      {
        unlink: () => {
          throw new Error(`EPERM: operation not permitted, unlink '${file}'`);
        },
      },
    );
    try {
      expect(existsSync(file)).toBe(true);
      expect(running.health.port).toBeGreaterThan(0);
      expect(events.find((entry) => entry.event === "config_unlink_failed")).toEqual({
        event: "config_unlink_failed",
        level: "warn",
        field: "OMB_GATEWAY_CONFIG_FILE",
      });
      const logged = JSON.stringify(events);
      expect(logged).not.toContain(file);
      expect(logged).not.toContain("EPERM");
      expectSecretFree(logged, bundle);
    } finally {
      await running.stop();
    }
  });

  const mainTs = fileURLToPath(new URL("../../src/gateway/main.ts", import.meta.url));

  function invalidEvent(stderr: string): Record<string, unknown> {
    const line = stderr.split(/\r?\n/).find((entry) => entry.startsWith('{"event":"config_invalid"'));
    if (!line) throw new Error(`no config_invalid line in: ${stderr}`);
    return JSON.parse(line) as Record<string, unknown>;
  }

  it("exits 2 with a stable field when the config path is not a regular file", () => {
    const dir = scratchDir();
    const result = spawnSync(process.execPath, [mainTs], {
      env: { ...process.env, OMB_GATEWAY_CONFIG_FILE: dir },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.status).toBe(2);
    expect(invalidEvent(result.stderr)).toMatchObject({
      event: "config_invalid",
      code: CONFIG_ERROR.source,
      field: "OMB_GATEWAY_CONFIG_FILE",
    });
  });

  it.skipIf(process.platform === "win32")("exits 2 without printing the bundle when the config file mode is too wide", () => {
    const bundle = fakeBundle();
    const dir = scratchDir();
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(bundle), { mode: 0o644 });
    chmodSync(file, 0o644);
    const result = spawnSync(process.execPath, [mainTs], {
      env: { ...process.env, OMB_GATEWAY_CONFIG_FILE: file },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.status).toBe(2);
    expect(invalidEvent(result.stderr)).toMatchObject({
      event: "config_invalid",
      code: CONFIG_ERROR.permissions,
      field: "OMB_GATEWAY_CONFIG_FILE",
    });
    expect(result.stderr).not.toContain(String(bundle.psk));
    expect(result.stderr).not.toContain(String(bundle.remoteStatic));
    expect(result.stderr).not.toContain(String(bundle.token));
    expect(existsSync(file)).toBe(true);
  });
});