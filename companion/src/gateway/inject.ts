// GW-402: controller-side enrollment injection and gateway launch for one microsandbox identity.
//
// The bundle is written to a host temp file (0600) in a 0700 temp directory, copied with `msb copy`, made
// node:node 0600 by a root guest exec, and the host file is deleted. No argv, environment variable or log line
// carries bundle content; the gateway process receives only the config file path. The gateway validates the
// file's owner and mode, reads it, then unlinks it before listening, so a sandbox restart has no config to reuse
// and the controller must inject again.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { msbRunner, type CommandResult, type CommandRunner } from "./inject-msb.ts";

export const GATEWAY_CONFIG_PATH = "/run/omb-gateway/config.json";
export const GATEWAY_CONFIG_ENV = "OMB_GATEWAY_CONFIG_FILE";
export const GATEWAY_ENTRYPOINT: readonly string[] = Object.freeze(["node", "/app/companion/src/gateway/main.ts"]);
export const DEFAULT_SANDBOX_USER = "node";
export const SANDBOX_ROOT_USER = "0";
export const DEFAULT_MSB_TIMEOUT_MS = 60_000;

const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONFIG_PATH = /^\/[A-Za-z0-9._/-]+$/;
const OWNER = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/;

/** The enrollment bundle the control plane issued for one identity. It is JSON and is never passed as argv or env. */
export interface EnrollmentBundle {
  readonly v?: number;
  readonly identityId: string;
  readonly deviceId: string;
  readonly hostUrl: string;
  readonly remoteStatic: string;
  readonly psk: string;
  readonly app?: string;
  readonly auth?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/** The controller's non-persisted lookup for an identity's bundle. It is deliberately not part of `SandboxSpec`. */
export type EnrollmentBundleProvider = (identityId: string) => Promise<EnrollmentBundle | null> | EnrollmentBundle | null;

export type InjectionStage = "input" | "copy" | "chown" | "chmod" | "start";

export class EnrollmentInjectionError extends Error {
  readonly stage: InjectionStage;
  readonly sandboxName: string;
  readonly exitCode: number | null;

  constructor(stage: InjectionStage, sandboxName: string, detail: string, exitCode: number | null = null) {
    super(`enrollment injection ${stage} failed for sandbox ${sandboxName}: ${detail}`);
    this.name = "EnrollmentInjectionError";
    this.stage = stage;
    this.sandboxName = sandboxName;
    this.exitCode = exitCode;
  }
}

export interface InjectEnrollmentOptions {
  readonly sandboxName: string;
  readonly bundle: EnrollmentBundle;
  readonly msbPath?: string;
  readonly runner?: CommandRunner;
  readonly timeoutMs?: number;
  readonly sandboxUser?: string;
  readonly configPath?: string;
  /** Test seam; production uses the OS temp directory. */
  readonly tempRoot?: string;
}

export interface InjectionResult {
  readonly sandboxName: string;
  readonly configPath: string;
  readonly configBytes: number;
  /** The per-call temp directory that held the bundle; it is gone when the promise resolves. */
  readonly tempDirectory: string;
  /** Every `msb` argv issued, in order. Paths and owners only; no bundle content. */
  readonly commands: readonly (readonly string[])[];
}

export interface StartGatewayOptions {
  readonly sandboxName: string;
  readonly msbPath?: string;
  readonly runner?: CommandRunner;
  readonly timeoutMs?: number;
  readonly sandboxUser?: string;
  readonly configPath?: string;
  readonly command?: readonly string[];
}

export interface GatewayStartResult {
  readonly sandboxName: string;
  readonly jobId: string | null;
  readonly commands: readonly (readonly string[])[];
}

export interface InjectorOptions {
  readonly msbPath?: string;
  readonly runner?: CommandRunner;
  readonly timeoutMs?: number;
  readonly sandboxUser?: string;
  readonly configPath?: string;
  readonly tempRoot?: string;
}

export interface InjectedGateway {
  readonly injection: InjectionResult;
  readonly start: GatewayStartResult;
}

function requireSandboxName(value: string): string {
  if (typeof value !== "string" || !SANDBOX_NAME.test(value)) {
    throw new EnrollmentInjectionError("input", typeof value === "string" && value.length > 0 ? value.slice(0, 64) : "?", "sandbox name is not valid");
  }
  return value;
}

function requireConfigPath(value: string | undefined, sandboxName: string): string {
  const path = value ?? GATEWAY_CONFIG_PATH;
  if (!CONFIG_PATH.test(path) || path.includes("..")) {
    throw new EnrollmentInjectionError("input", sandboxName, "config path is not valid");
  }
  return path;
}

function requireOwner(sandboxUser: string | undefined, sandboxName: string): string {
  const user = (sandboxUser ?? DEFAULT_SANDBOX_USER).trim();
  if (user.length === 0 || !OWNER.test(user)) {
    throw new EnrollmentInjectionError("input", sandboxName, "sandbox user is not valid");
  }
  return user;
}

function chownTarget(sandboxUser: string): string {
  return sandboxUser.includes(":") ? sandboxUser : `${sandboxUser}:${sandboxUser}`;
}

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("→"))
    .pop();
  return (line ?? "").slice(0, 240);
}

function failureDetail(result: CommandResult): string {
  if (result.spawnError) return `msb unavailable: ${result.spawnError}`;
  const line = firstLine(result.stderr) || firstLine(result.stdout);
  return line.length > 0 ? line : `msb exited ${result.code}`;
}

function serializeBundle(bundle: EnrollmentBundle, sandboxName: string): Buffer {
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new EnrollmentInjectionError("input", sandboxName, "bundle is not a JSON object");
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(bundle);
  } catch {
    text = undefined;
  }
  if (typeof text !== "string") throw new EnrollmentInjectionError("input", sandboxName, "bundle is not JSON-serializable");
  return Buffer.from(text, "utf8");
}

async function runStage(
  runner: CommandRunner,
  argv: string[],
  timeoutMs: number,
  stage: InjectionStage,
  sandboxName: string,
  commands: string[][],
): Promise<CommandResult> {
  commands.push(argv);
  let result: CommandResult;
  try {
    result = await runner.run(argv, timeoutMs);
  } catch {
    throw new EnrollmentInjectionError(stage, sandboxName, "msb command failed to run");
  }
  if (result.code !== 0) throw new EnrollmentInjectionError(stage, sandboxName, failureDetail(result), result.code);
  return result;
}

export async function injectEnrollmentBundle(options: InjectEnrollmentOptions): Promise<InjectionResult> {
  const sandboxName = requireSandboxName(options.sandboxName);
  const configPath = requireConfigPath(options.configPath, sandboxName);
  const owner = chownTarget(requireOwner(options.sandboxUser, sandboxName));
  const data = serializeBundle(options.bundle, sandboxName);
  const runner = options.runner ?? msbRunner(options.msbPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MSB_TIMEOUT_MS;
  const commands: string[][] = [];
  let tempDirectory: string | null = null;
  let mayHaveGuestFile = false;
  try {
    tempDirectory = mkdtempSync(join(options.tempRoot ?? tmpdir(), "omb-gw-inject-"));
    const hostFile = join(tempDirectory, "bundle.json");
    writeFileSync(hostFile, data, { mode: 0o600 });
    try {
      chmodSync(hostFile, 0o600);
    } catch {
      // Windows does not map POSIX modes onto files; the guest copy is chmodded in the sandbox.
    }
    mayHaveGuestFile = true;
    await runStage(runner, ["copy", hostFile, `${sandboxName}:${configPath}`], timeoutMs, "copy", sandboxName, commands);
    await runStage(
      runner,
      ["exec", "-u", SANDBOX_ROOT_USER, sandboxName, "--", "chown", owner, configPath],
      timeoutMs,
      "chown",
      sandboxName,
      commands,
    );
    await runStage(
      runner,
      ["exec", "-u", SANDBOX_ROOT_USER, sandboxName, "--", "chmod", "0600", configPath],
      timeoutMs,
      "chmod",
      sandboxName,
      commands,
    );
    return { sandboxName, configPath, configBytes: data.length, tempDirectory, commands };
  } catch (error) {
    if (mayHaveGuestFile) {
      const cleanup = ["exec", "-u", SANDBOX_ROOT_USER, sandboxName, "--", "rm", "-f", configPath];
      commands.push(cleanup);
      try {
        await runner.run(cleanup, timeoutMs);
      } catch {
        // Cleanup is best effort; the original failure is the one reported.
      }
    }
    throw error instanceof EnrollmentInjectionError ? error : new EnrollmentInjectionError("copy", sandboxName, "injection failed");
  } finally {
    if (tempDirectory !== null) {
      try {
        rmSync(tempDirectory, { recursive: true, force: true });
      } catch {
        // Nothing else to do with a temp directory the OS will reap.
      }
    }
  }
}

export function startGatewayArgs(options: StartGatewayOptions): string[] {
  const sandboxName = requireSandboxName(options.sandboxName);
  const configPath = requireConfigPath(options.configPath, sandboxName);
  const user = requireOwner(options.sandboxUser, sandboxName);
  const command = options.command ?? GATEWAY_ENTRYPOINT;
  if (command.length === 0) throw new EnrollmentInjectionError("input", sandboxName, "gateway command is empty");
  return ["exec", "-d", "-u", user, "-e", `${GATEWAY_CONFIG_ENV}=${configPath}`, sandboxName, "--", ...command];
}

export async function startGatewayInSandbox(options: StartGatewayOptions): Promise<GatewayStartResult> {
  const argv = startGatewayArgs(options);
  const sandboxName = options.sandboxName;
  const runner = options.runner ?? msbRunner(options.msbPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MSB_TIMEOUT_MS;
  let result: CommandResult;
  try {
    result = await runner.run(argv, timeoutMs);
  } catch {
    throw new EnrollmentInjectionError("start", sandboxName, "msb command failed to run");
  }
  if (result.code !== 0) throw new EnrollmentInjectionError("start", sandboxName, failureDetail(result), result.code);
  const jobId = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? null;
  return { sandboxName, jobId, commands: [argv] };
}

export class EnrollmentInjector {
  private readonly defaults: InjectorOptions;

  constructor(options: InjectorOptions = {}) {
    this.defaults = options;
  }

  inject(options: { readonly sandboxName: string; readonly bundle: EnrollmentBundle }): Promise<InjectionResult> {
    return injectEnrollmentBundle({ ...this.defaults, ...options });
  }

  start(options: { readonly sandboxName: string }): Promise<GatewayStartResult> {
    return startGatewayInSandbox({ ...this.defaults, ...options });
  }

  async injectAndStart(options: { readonly sandboxName: string; readonly bundle: EnrollmentBundle }): Promise<InjectedGateway> {
    const injection = await this.inject(options);
    const start = await this.start({ sandboxName: options.sandboxName });
    return { injection, start };
  }
}