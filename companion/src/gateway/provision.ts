// One-time provisioning (GW-303): the host mints a device for a gateway identity, and the token leaves this process
// once. A page never mints one; the operator runs this on the host, and devices.json holds only the token's SHA-256.
//
//   node dist/gateway/provision.js --name "Chrome on the laptop" [--app web-gateway/0.1.0] [--routes any|local] [--file PATH]
//
// It refuses a devices.json it could not read: overwriting one would silently unpair every phone on that computer.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { cleanDeviceName, MAX_DEVICES, type DeviceRecord } from "../devices.ts";
import { platformLabel } from "../e2e/platform.ts";
import { DATA_DIR, ensureDataDir, writeFileAtomic } from "../state.ts";

/** What a gateway reports in `payload1.app`, so its badge says "web" from the first session. */
export const DEFAULT_GATEWAY_APP = "web-gateway/0.1.0";

export interface ProvisionRequest {
  readonly name: string;
  readonly app?: string;
  readonly routes?: "any" | "local";
  /** devices.json to write; the sidecar's own by default. */
  readonly file?: string;
  readonly now?: number;
}

export type ProvisionedDevice = Omit<DeviceRecord, "tokenHash"> & { token: string };

export type ProvisionOutcome = { ok: true; device: ProvisionedDevice } | { ok: false; error: string };

interface StoredDevice {
  id: string;
  tokenHash: string;
  [key: string]: unknown;
}

const devicesFile = (file: string | undefined): string => file ?? join(DATA_DIR, "devices.json");

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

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

/**
 * Mints one device. The token is returned once and never written: only its SHA-256 goes to disk, so a copy of
 * devices.json is not a working credential. The record starts with the same grants a paired phone gets — none — and
 * the owner enables what it may do afterwards.
 */
export function provisionDevice(request: ProvisionRequest): ProvisionOutcome {
  const file = devicesFile(request.file);
  const devices = readStored(file);
  if (devices === null) return { ok: false, error: `${file} could not be read as a device list; nothing was written` };
  if (devices.length >= MAX_DEVICES) {
    return { ok: false, error: `already ${MAX_DEVICES} devices; remove one before provisioning another` };
  }
  const now = request.now ?? Date.now();
  const app = request.app ?? DEFAULT_GATEWAY_APP;
  const token = `omb_${randomBytes(32).toString("base64url")}`;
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
    ensureDataDir();
    writeFileAtomic(file, JSON.stringify({ devices: [...devices, record] }, null, 2));
  } catch (error) {
    return { ok: false, error: `could not save the device: ${(error as Error).message}` };
  }
  const { tokenHash: _tokenHash, ...rest } = record;
  return { ok: true, device: { ...(rest as Omit<ProvisionedDevice, "token">), token } };
}

/** `--name value` / `--name=value`; unknown flags are refused rather than ignored, so a typo cannot mint a device
 * with the wrong grant. */
export function parseProvisionArgs(argv: readonly string[]): ProvisionRequest | { error: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) return { error: `unexpected argument: ${argument}` };
    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument.slice(2) : argument.slice(2, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (!["name", "app", "routes", "file"].includes(flag)) return { error: `unknown flag: --${flag}` };
    const value = inline ?? argv[(index += 1)];
    if (value === undefined || value === "") return { error: `--${flag} needs a value` };
    if (values.has(flag)) return { error: `--${flag} given twice` };
    values.set(flag, value);
  }
  const name = values.get("name");
  if (!name) return { error: "--name is required" };
  const routes = values.get("routes");
  if (routes !== undefined && routes !== "any" && routes !== "local") return { error: "--routes must be any or local" };
  return {
    name,
    ...(values.get("app") ? { app: values.get("app") } : {}),
    ...(routes ? { routes: routes as "any" | "local" } : {}),
    ...(values.get("file") ? { file: values.get("file") } : {}),
  };
}

const main = (): number => {
  const parsed = parseProvisionArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`provision: ${parsed.error}`);
    return 2;
  }
  const outcome = provisionDevice(parsed);
  if (!outcome.ok) {
    console.error(`provision: ${outcome.error}`);
    return 1;
  }
  // The token goes to stdout once, alone, so a script can pipe it into a secret store; the audit line names the device
  // and never the token.
  console.error(`provision: added ${outcome.device.name} (${outcome.device.id}) as ${outcome.device.lastPlatform ?? "unknown"}`);
  console.log(JSON.stringify({ id: outcome.device.id, name: outcome.device.name, token: outcome.device.token }));
  return 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
