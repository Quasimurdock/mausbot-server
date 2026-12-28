// Host-side device credentials for gateway identities: mint, revoke, rotate. The operator runs this on the host;
// devices.json holds only each token's SHA-256 and a token leaves this process once, so a page never mints one.
//
//   node dist/gateway/provision.js --name "Chrome on the laptop" [--app web-gateway/0.1.0] [--routes any|local]
//                                  [--max-devices N] [--file PATH]
//   node dist/gateway/provision.js revoke (--id ID | --name NAME) [--file PATH]
//   node dist/gateway/provision.js rotate --id ID [--file PATH]
//
// It refuses a devices.json it could not read: overwriting one would silently unpair every phone on that computer.
// A revoked record is refused by the host on its next start; rotation reissues the same device id with a new token,
// and the control plane hands that token to the replacement enrollment bundle and sandbox.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { cleanDeviceName, MAX_DEVICES, type PublicDevice } from "../devices.ts";
import { platformLabel } from "../e2e/platform.ts";
import { DATA_DIR, ensureDataDir, writeFileAtomic } from "../state.ts";

/** What a gateway reports in `payload1.app`, so its badge says "web" from the first session. */
export const DEFAULT_GATEWAY_APP = "web-gateway/0.1.0";

/** Upper bound for an operator-raised provisioning cap. Every handshake tries each stored device's psk, so the
 * stored fleet size is also the per-handshake cost; phone pairing keeps its own MAX_DEVICES limit. */
export const MAX_DEVICES_CEILING = 200;

export interface ProvisionRequest {
  readonly name: string;
  readonly app?: string;
  readonly routes?: "any" | "local";
  /** devices.json to write; the sidecar's own by default. */
  readonly file?: string;
  readonly now?: number;
  /** Refuses the device once this many records are stored; MAX_DEVICES unless the operator sets it. */
  readonly maxDevices?: number;
  readonly audit?: DeviceAuditSink;
}

export type ProvisionedDevice = PublicDevice & { token: string };

export type ProvisionOutcome = { ok: true; device: ProvisionedDevice } | { ok: false; error: string };

/** One record per provisioned, revoked or rotated device. It names the device and never carries a token, hash or psk. */
export interface DeviceAuditEvent {
  readonly event: "gateway.device.provisioned" | "gateway.device.revoked" | "gateway.device.rotated";
  readonly at: number;
  readonly deviceId: string;
  readonly name: string;
}

export type DeviceAuditSink = (event: DeviceAuditEvent) => void;

export interface RevokeRequest {
  /** The stored device id, or the display name when exactly one device has it. */
  readonly id?: string;
  readonly name?: string;
  readonly file?: string;
  readonly now?: number;
  readonly audit?: DeviceAuditSink;
}

export type RevokeFailure = "invalid_request" | "unreadable" | "not_found" | "ambiguous" | "write_failed";

export type RevokeOutcome =
  | { ok: true; device: PublicDevice; audit: DeviceAuditEvent }
  | { ok: false; reason: RevokeFailure; error: string };

export interface RotateRequest {
  readonly id: string;
  readonly file?: string;
  readonly now?: number;
  readonly audit?: DeviceAuditSink;
}

export type RotateFailure = "invalid_request" | "unreadable" | "not_found" | "write_failed";

export type RotateOutcome =
  | { ok: true; device: ProvisionedDevice; audit: DeviceAuditEvent }
  | { ok: false; reason: RotateFailure; error: string };

interface StoredDevice {
  id: string;
  tokenHash: string;
  [key: string]: unknown;
}

const devicesFile = (file: string | undefined): string => file ?? join(DATA_DIR, "devices.json");

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const newToken = (): string => `omb_${randomBytes(32).toString("base64url")}`;

/** Only `id` and `tokenHash` make a stored row a device, exactly as `DeviceRegistry` reads the file. Everything else
 * is carried through untouched: this tool must not reformat a record it does not understand into a different one. */
function readStored(file: string): StoredDevice[] | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.devices)) return null;
    return parsed.devices.filter(
      (device: unknown): device is StoredDevice =>
        typeof (device as StoredDevice)?.id === "string" && typeof (device as StoredDevice)?.tokenHash === "string",
    );
  } catch {
    return null;
  }
}

function saveStored(file: string, devices: readonly StoredDevice[]): void {
  ensureDataDir();
  writeFileAtomic(file, JSON.stringify({ devices }, null, 2));
}

function publicDevice(record: StoredDevice): PublicDevice {
  const { tokenHash: _tokenHash, ...rest } = record;
  return { ...rest, name: cleanDeviceName(rest.name) } as PublicDevice;
}

/**
 * Mints one device. The token is returned once and never written: only its SHA-256 goes to disk, so a copy of
 * devices.json is not a working credential. The record starts with the same grants a paired phone gets — none — and
 * the owner enables what it may do afterwards.
 */
export function provisionDevice(request: ProvisionRequest): ProvisionOutcome {
  const limit = request.maxDevices ?? MAX_DEVICES;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DEVICES_CEILING) {
    return { ok: false, error: `maxDevices must be an integer between 1 and ${MAX_DEVICES_CEILING}` };
  }
  const file = devicesFile(request.file);
  const devices = readStored(file);
  if (devices === null) return { ok: false, error: `${file} could not be read as a device list; nothing was written` };
  if (devices.length >= limit) {
    return { ok: false, error: `already ${limit} devices; remove one before provisioning another` };
  }
  const now = request.now ?? Date.now();
  const app = request.app ?? DEFAULT_GATEWAY_APP;
  const token = newToken();
  const platform = platformLabel(app);
  const record: StoredDevice = {
    id: randomUUID(),
    name: cleanDeviceName(request.name),
    tokenHash: sha256(token),
    createdAt: now,
    lastSeenAt: now,
    cloudDesktopAccess: false,
    browserControlAccess: false,
    routes: request.routes === "local" ? "local" : "any",
    ...(platform === "unknown" ? {} : { lastPlatform: platform }),
  };
  try {
    saveStored(file, [...devices, record]);
  } catch (error) {
    return { ok: false, error: `could not save the device: ${(error as Error).message}` };
  }
  const device = publicDevice(record);
  request.audit?.({ event: "gateway.device.provisioned", at: now, deviceId: device.id, name: device.name });
  return { ok: true, device: { ...device, token } };
}

/**
 * Removes one stored device and leaves every other record as it is. Nothing is written unless the file was readable
 * and the device matched; the audit event names the device and never carries a credential.
 */
export function revokeProvisionedDevice(request: RevokeRequest): RevokeOutcome {
  const { id, name } = request;
  if ((id === undefined) === (name === undefined)) {
    return { ok: false, reason: "invalid_request", error: "revoke needs exactly one of id or name" };
  }
  if (id !== undefined && id.length === 0) {
    return { ok: false, reason: "invalid_request", error: "revoke needs a non-empty id" };
  }
  if (name !== undefined && name.trim().length === 0) {
    return { ok: false, reason: "invalid_request", error: "revoke needs a non-empty name" };
  }
  const file = devicesFile(request.file);
  const stored = readStored(file);
  if (stored === null) return { ok: false, reason: "unreadable", error: `${file} could not be read as a device list; nothing was written` };

  const wantedName = name === undefined ? null : cleanDeviceName(name);
  const matches =
    id !== undefined
      ? stored.flatMap((device, at) => (device.id === id ? [at] : []))
      : stored.flatMap((device, at) => (wantedName !== null && cleanDeviceName(device.name) === wantedName ? [at] : []));
  if (matches.length === 0) {
    return id !== undefined
      ? { ok: false, reason: "not_found", error: `no device with id ${id} in ${file}` }
      : { ok: false, reason: "not_found", error: `no device named "${wantedName}" in ${file}` };
  }
  if (matches.length > 1) {
    const ids = matches.map((at) => stored[at].id).join(", ");
    return {
      ok: false,
      reason: "ambiguous",
      error: `${matches.length} devices are named "${wantedName}"; revoke by id (${ids})`,
    };
  }

  const index = matches[0];
  const removed = stored[index];
  try {
    saveStored(file, stored.filter((_, at) => at !== index));
  } catch (error) {
    return { ok: false, reason: "write_failed", error: `could not save the device removal: ${(error as Error).message}` };
  }
  const device = publicDevice(removed);
  const audit: DeviceAuditEvent = {
    event: "gateway.device.revoked",
    at: request.now ?? Date.now(),
    deviceId: device.id,
    name: device.name,
  };
  request.audit?.(audit);
  return { ok: true, device, audit };
}

/**
 * Reissues the same device id with a fresh token: one record, only the new token's hash on disk, and the old token
 * stops authenticating immediately. The new token is returned once; the replacement enrollment bundle and sandbox
 * that carry it are the control plane's job.
 */
export function rotateProvisionedDevice(request: RotateRequest): RotateOutcome {
  if (!request.id) return { ok: false, reason: "invalid_request", error: "rotate needs a non-empty id" };
  const file = devicesFile(request.file);
  const stored = readStored(file);
  if (stored === null) return { ok: false, reason: "unreadable", error: `${file} could not be read as a device list; nothing was written` };
  const index = stored.findIndex((device) => device.id === request.id);
  if (index === -1) return { ok: false, reason: "not_found", error: `no device with id ${request.id} in ${file}` };

  const token = newToken();
  const updated: StoredDevice = { ...stored[index], tokenHash: sha256(token) };
  try {
    saveStored(file, stored.map((device, at) => (at === index ? updated : device)));
  } catch (error) {
    return { ok: false, reason: "write_failed", error: `could not save the rotated device: ${(error as Error).message}` };
  }
  const device: ProvisionedDevice = { ...publicDevice(updated), token };
  const audit: DeviceAuditEvent = {
    event: "gateway.device.rotated",
    at: request.now ?? Date.now(),
    deviceId: device.id,
    name: device.name,
  };
  request.audit?.(audit);
  return { ok: true, device, audit };
}

/** `--flag value` / `--flag=value`; unknown flags are refused rather than ignored, so a typo cannot change the wrong
 * device. */
function parseFlags(argv: readonly string[], allowed: readonly string[]): Map<string, string> | { error: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) return { error: `unexpected argument: ${argument}` };
    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument.slice(2) : argument.slice(2, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (!allowed.includes(flag)) return { error: `unknown flag: --${flag}` };
    const value = inline ?? argv[(index += 1)];
    if (value === undefined || value === "") return { error: `--${flag} needs a value` };
    if (values.has(flag)) return { error: `--${flag} given twice` };
    values.set(flag, value);
  }
  return values;
}

/** `--name value` / `--name=value`; unknown flags are refused rather than ignored, so a typo cannot mint a device
 * with the wrong grant. */
export function parseProvisionArgs(argv: readonly string[]): ProvisionRequest | { error: string } {
  const values = parseFlags(argv, ["name", "app", "routes", "file", "max-devices"]);
  if ("error" in values) return values;
  const name = values.get("name");
  if (!name) return { error: "--name is required" };
  const routes = values.get("routes");
  if (routes !== undefined && routes !== "any" && routes !== "local") return { error: "--routes must be any or local" };
  let maxDevices: number | undefined;
  const rawMax = values.get("max-devices");
  if (rawMax !== undefined) {
    maxDevices = /^[1-9]\d*$/.test(rawMax) ? Number(rawMax) : Number.NaN;
    if (!Number.isInteger(maxDevices) || maxDevices > MAX_DEVICES_CEILING) {
      return { error: `--max-devices must be an integer between 1 and ${MAX_DEVICES_CEILING}` };
    }
  }
  return {
    name,
    ...(values.get("app") ? { app: values.get("app") } : {}),
    ...(routes ? { routes: routes as "any" | "local" } : {}),
    ...(values.get("file") ? { file: values.get("file") } : {}),
    ...(maxDevices !== undefined ? { maxDevices } : {}),
  };
}

export type ProvisionCommand =
  | { readonly command: "provision"; readonly request: ProvisionRequest }
  | { readonly command: "revoke"; readonly request: RevokeRequest }
  | { readonly command: "rotate"; readonly request: RotateRequest };

/** Flags without a subcommand keep the original provisioning behaviour; `revoke` and `rotate` name one device. */
export function parseProvisionCommand(argv: readonly string[]): ProvisionCommand | { error: string } {
  const [subcommand, ...rest] = argv;
  if (subcommand === "revoke") {
    const flags = parseFlags(rest, ["id", "name", "file"]);
    if ("error" in flags) return flags;
    const id = flags.get("id");
    const name = flags.get("name");
    if ((id === undefined) === (name === undefined)) return { error: "revoke needs exactly one of --id or --name" };
    const file = flags.get("file");
    return {
      command: "revoke",
      request: { ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}), ...(file !== undefined ? { file } : {}) },
    };
  }
  if (subcommand === "rotate") {
    const flags = parseFlags(rest, ["id", "file"]);
    if ("error" in flags) return flags;
    const id = flags.get("id");
    if (id === undefined) return { error: "rotate needs --id" };
    const file = flags.get("file");
    return { command: "rotate", request: { id, ...(file !== undefined ? { file } : {}) } };
  }
  const request = parseProvisionArgs(argv);
  return "error" in request ? request : { command: "provision", request };
}

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const consoleIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

/** stdout carries one JSON result; the token appears there once and never on stderr. The audit line on stderr is the
 * JSON event, so a log collector can keep it without seeing a credential. */
export function runProvisionCli(argv: readonly string[], io: CliIo = consoleIo): number {
  const parsed = parseProvisionCommand(argv);
  if ("error" in parsed) {
    io.stderr(`provision: ${parsed.error}`);
    return 2;
  }
  if (parsed.command === "provision") {
    const outcome = provisionDevice(parsed.request);
    if (!outcome.ok) {
      io.stderr(`provision: ${outcome.error}`);
      return 1;
    }
    // The token goes to stdout once, alone, so a script can pipe it into a secret store; the audit line names the
    // device and never the token.
    io.stderr(`provision: added ${outcome.device.name} (${outcome.device.id}) as ${outcome.device.lastPlatform ?? "unknown"}`);
    io.stdout(JSON.stringify({ id: outcome.device.id, name: outcome.device.name, token: outcome.device.token }));
    return 0;
  }
  const audit: DeviceAuditSink = (event) => io.stderr(JSON.stringify(event));
  if (parsed.command === "revoke") {
    const outcome = revokeProvisionedDevice({ ...parsed.request, audit });
    if (!outcome.ok) {
      io.stderr(`provision: ${outcome.error}`);
      return 1;
    }
    io.stdout(JSON.stringify({ id: outcome.device.id, name: outcome.device.name, revoked: true }));
    return 0;
  }
  const outcome = rotateProvisionedDevice({ ...parsed.request, audit });
  if (!outcome.ok) {
    io.stderr(`provision: ${outcome.error}`);
    return 1;
  }
  io.stdout(JSON.stringify({ id: outcome.device.id, name: outcome.device.name, token: outcome.device.token }));
  return 0;
}

const main = (): number => runProvisionCli(process.argv.slice(2));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
