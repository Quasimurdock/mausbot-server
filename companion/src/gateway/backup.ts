// GW-605: backup and restore of the web gateway controller's state.
//
// A backup carries the controller's durable state (the SQLite state database), the host's device-token hash store
// (devices.json, hashes only), the secret-store references in credential_refs and the non-secret context a new host
// needs: an OCI image reference, the host public key and the browser route. A running sandbox's memory is never
// backed up because it holds the live psk; a restore builds fresh sandboxes from the image and the enrollment bundle
// the control plane re-injects (GW-402), and never trusts the old host's sandboxes.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { FILE_MODE, writeFileAtomic } from "../state.ts";
import type { DesiredState } from "./reconcile.ts";
import type { SandboxState } from "./sandbox.ts";
import { GatewayStateDb, verifyStateDb, type StateDbVerification } from "./state-db.ts";

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_MANIFEST_FILE = "manifest.json";
export const BACKUP_DEVICES_FILE = "devices.json";

const STATE_FILE_PREFIX = "state-";
const DEVICE_TOKEN_SHAPE = /omb_[A-Za-z0-9_-]/;
const SECRET_FIELD_NAME = /token|psk|secret|password|passwd|bearer|authorization|cookie/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HASH_FIELD = "tokenHash";
const TOKEN_PREFIX_BYTES = Buffer.from("omb_", "ascii");

export type BackupErrorCode =
  | "BACKUP_OUT_DIR"
  | "BACKUP_STATE_DB"
  | "BACKUP_VERIFY_FAILED"
  | "BACKUP_DEVICES"
  | "BACKUP_SECRET"
  | "RESTORE_ARGUMENT"
  | "RESTORE_TARGET_EXISTS"
  | "RESTORE_CHECKSUM_MISMATCH"
  | "RESTORE_MANIFEST"
  | "RESTORE_BACKUP_CORRUPT"
  | "RESTORE_DEVICES";

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(message: string, code: BackupErrorCode) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

export type BackupInventoryState = "included" | "pending-gw-401" | "excluded";

export interface BackupInventoryItem {
  readonly id: string;
  readonly state: BackupInventoryState;
  readonly containsSecret: boolean;
  readonly source: string;
  readonly detail: string;
}

export interface BackupInventory {
  readonly version: number;
  readonly backedUp: readonly BackupInventoryItem[];
  readonly notBackedUp: readonly BackupInventoryItem[];
}

/** The catalogue every manifest repeats: what a backup holds, and what it must never hold. */
export const BACKUP_MANIFEST: BackupInventory = {
  version: BACKUP_FORMAT_VERSION,
  backedUp: [
    {
      id: "controller-state-db",
      state: "included",
      containsSecret: false,
      source: "GatewayStateDb SQLite database",
      detail: "identities, desired and observed state, leases, credential references and the audit log",
    },
    {
      id: "credential-refs",
      state: "included",
      containsSecret: false,
      source: "credential_refs.ciphertext_ref",
      detail: "opaque references into the secret store; ciphertext and key material stay there",
    },
    {
      id: "device-token-hashes",
      state: "included",
      containsSecret: false,
      source: "devices.json tokenHash fields",
      detail: "SHA-256 hashes only; a copy of the file cannot authenticate a device",
    },
    {
      id: "oci-image",
      state: "pending-gw-401",
      containsSecret: false,
      source: "SandboxSpec.image and deployment config",
      detail: "the gateway image does not exist yet; record and pin its digest when GW-401 lands",
    },
    {
      id: "host-public-key",
      state: "included",
      containsSecret: false,
      source: "host E2E transport public key",
      detail: "public half for the enrollment bundle; the host private key never leaves the origin host",
    },
    {
      id: "routing-config",
      state: "included",
      containsSecret: false,
      source: "outer reverse proxy and per-identity edge route",
      detail: "host names and route mapping for browser traffic; rebuilt from the deployment config",
    },
  ],
  notBackedUp: [
    {
      id: "vm-memory-snapshot",
      state: "excluded",
      containsSecret: true,
      source: "running micro VM memory",
      detail: "memory holds the live psk and transport key; a restore is a fresh sandbox, never a snapshot",
    },
    {
      id: "plaintext-psk",
      state: "excluded",
      containsSecret: true,
      source: "enrollment bundle and secret store plaintext",
      detail: "derived from the device token and the host public key; re-derived and re-injected on restore",
    },
    {
      id: "plaintext-device-token",
      state: "excluded",
      containsSecret: true,
      source: "provisioning and rotation output",
      detail: "shown once by provision or rotate; only its SHA-256 hash is kept",
    },
    {
      id: "host-private-key",
      state: "excluded",
      containsSecret: true,
      source: "origin host identity",
      detail: "stays on the origin host; the controller keeps only the public key",
    },
    {
      id: "bridge-loopback-secret",
      state: "excluded",
      containsSecret: true,
      source: "LoopbackOriginBridge session",
      detail: "generated per open session in memory; never persisted",
    },
  ],
};

export type BackupContextField =
  | { readonly status: "recorded"; readonly detail: string; readonly value: string | Readonly<Record<string, string>> }
  | { readonly status: "pending"; readonly detail: string };

/** Non-secret deployment context an operator may supply with a backup. */
export interface BackupHostContext {
  readonly hostPublicKey?: string;
  readonly hostKeyId?: string;
  readonly ociImage?: string;
  readonly routing?: Readonly<Record<string, string>>;
}

export interface BackupFileDigest {
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BackupStateFile extends BackupFileDigest {
  readonly verification: StateDbVerification;
}

export interface BackupDevicesFile extends BackupFileDigest {
  readonly devices: number;
}

export interface BackupCredentialRef {
  readonly identityId: string;
  readonly reference: string;
  readonly updatedAt: number;
}

export interface BackupManifest {
  readonly formatVersion: number;
  readonly createdAt: number;
  readonly createdAtIso: string;
  readonly files: {
    readonly stateDb: BackupStateFile;
    readonly deviceHashes?: BackupDevicesFile;
  };
  readonly identityCount: number;
  readonly credentialRefs: readonly BackupCredentialRef[];
  readonly context: {
    readonly ociImage: BackupContextField;
    readonly hostPublicKey: BackupContextField;
    readonly routing: BackupContextField;
  };
  readonly inventory: BackupInventory;
}

export interface BackupControllerOptions {
  /** An open state database to snapshot. Either this or `dbPath` is required. */
  readonly stateDb?: GatewayStateDb;
  /** The state database file to snapshot when `stateDb` is not given. */
  readonly dbPath?: string;
  /** devices.json to copy; it is checked to hold token hashes only before anything is written. */
  readonly devicesFile?: string;
  /** A new or empty directory. Existing backups are never overwritten. */
  readonly outDir: string;
  readonly now?: number;
  /** Non-secret host context recorded in the manifest. */
  readonly manifest?: BackupHostContext;
}

export interface BackupResult {
  readonly directory: string;
  readonly manifestFile: string;
  readonly manifest: BackupManifest;
  readonly stateDbFile: string;
  readonly devicesBackupFile?: string;
  readonly durationMs: number;
}

export interface RestoredIdentity {
  readonly identityId: string;
  readonly desired: DesiredState;
  readonly generation: number;
  readonly sandbox: string;
  readonly removed: boolean;
  readonly lastState: SandboxState | null;
}

export interface RestoreControllerOptions {
  /** The state database backup file (for example `state-<timestamp>.db`). */
  readonly backupFile: string;
  /** Defaults to `manifest.json` beside `backupFile` when that file exists. */
  readonly manifestFile?: string;
  /** The state database to create. It must not exist. */
  readonly dbPath: string;
  /** Where to restore devices.json. It must not exist; the source is the sibling backup file. */
  readonly devicesFile?: string;
  /** Explicit source for devices.json when the backup directory was rearranged. */
  readonly devicesSource?: string;
}

export interface RestoreResult {
  readonly dbPath: string;
  readonly identities: readonly RestoredIdentity[];
  readonly verification: StateDbVerification;
  readonly manifestChecked: boolean;
  readonly devicesFile?: string;
  readonly devicesRestored?: number;
  readonly durationMs: number;
}

export type RestoreStepStatus = "implemented" | "pending-gw-402" | "pending-gw-604";

export interface RestoreStep {
  readonly id: string;
  readonly status: RestoreStepStatus;
  readonly detail: string;
}

/** The restore sequence, including the two steps that are not built yet. */
export const RESTORE_PLAN: readonly RestoreStep[] = [
  {
    id: "verify-and-restore-state",
    status: "implemented",
    detail:
      "verify the state database backup (manifest sha256, integrity_check, schema version) and copy it to the new host",
  },
  {
    id: "restore-device-hashes",
    status: "implemented",
    detail: "copy devices.json; only token hashes travel, no device token exists in the backup",
  },
  {
    id: "reconcile-empty-sandboxes",
    status: "implemented",
    detail:
      "the new host's Reconciler inspects its own provider and ensures a fresh sandbox per running identity; old observations are replaced, never trusted",
  },
  {
    id: "remove-revoked",
    status: "implemented",
    detail: "revoked identities are removed on the new host and never ensured; an old sandbox is not adopted",
  },
  {
    id: "inject-enrollment-bundle",
    status: "pending-gw-402",
    detail:
      "the control plane must re-inject the enrollment bundle (derived psk, transport public key) into the fresh sandbox from the image and the encrypted secret store; not implemented yet",
  },
  {
    id: "connect-by-epoch",
    status: "pending-gw-604",
    detail:
      "the gateway dials and the host accepts only an epoch above its persisted high-water mark and closes the previous session; fencing is not implemented, so cross-host active/standby stays disabled",
  },
];

export interface SecretScanHit {
  readonly file: string;
  readonly kind: "needle" | "device-token";
  readonly needleIndex: number | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const elapsedMs = (started: number): number => Math.round((performance.now() - started) * 1000) / 1000;

function setPrivateMode(path: string): void {
  try {
    chmodSync(path, FILE_MODE);
  } catch {
    // Windows does not expose POSIX modes; the directory is still created 0700.
  }
}

function fileDigest(path: string): { bytes: number; sha256: string } {
  const bytes = readFileSync(path);
  return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function prepareEmptyDirectory(outDir: string): void {
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) {
      throw new BackupError(`${outDir}: backup output path is not a directory`, "BACKUP_OUT_DIR");
    }
    if (readdirSync(outDir).length > 0) {
      throw new BackupError(`${outDir}: backup output directory is not empty; refusing to overwrite`, "BACKUP_OUT_DIR");
    }
    return;
  }
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  setPrivateMode(outDir);
}

function assertNoTokenShape(text: string, what: string): void {
  if (DEVICE_TOKEN_SHAPE.test(text)) {
    throw new BackupError(`${what} contains a device-token-shaped value; refusing to back it up`, "BACKUP_SECRET");
  }
}

function assertDevicesRecordSecretFree(value: unknown, path: string): void {
  if (typeof value === "string") {
    assertNoTokenShape(value, path);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertDevicesRecordSecretFree(entry, path);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key !== HASH_FIELD && SECRET_FIELD_NAME.test(key) && entry !== undefined && entry !== null && entry !== "") {
      throw new BackupError(
        `${path}: field "${key}" looks like a plaintext credential; refusing to back it up`,
        "BACKUP_SECRET",
      );
    }
    assertDevicesRecordSecretFree(entry, path);
  }
}

function readDevicesForBackup(path: string): { devices: number } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new BackupError(`${path}: cannot be read: ${messageOf(error)}`, "BACKUP_DEVICES");
  }
  assertNoTokenShape(text, path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BackupError(`${path}: is not a valid device list`, "BACKUP_DEVICES");
  }
  const list = (parsed as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) throw new BackupError(`${path}: is not a valid device list`, "BACKUP_DEVICES");
  let devices = 0;
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new BackupError(`${path}: has a device row that cannot be understood`, "BACKUP_DEVICES");
    }
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record[HASH_FIELD] !== "string") {
      throw new BackupError(`${path}: has a device row without id or tokenHash`, "BACKUP_DEVICES");
    }
    if (!SHA256_HEX.test(record[HASH_FIELD] as string)) {
      throw new BackupError(
        `${path}: tokenHash is not a SHA-256 hex digest; refusing to back up a possible plaintext credential`,
        "BACKUP_SECRET",
      );
    }
    assertDevicesRecordSecretFree(record, path);
    devices += 1;
  }
  return { devices };
}

function buildContext(supplied: BackupHostContext | undefined): BackupManifest["context"] {
  const ociImage: BackupContextField =
    supplied?.ociImage !== undefined
      ? { status: "recorded", detail: "gateway image reference; pin it by digest", value: supplied.ociImage }
      : { status: "pending", detail: "GW-401 gateway OCI image is not built yet; record its digest here once it is" };
  const hostPublicKey: BackupContextField =
    supplied?.hostPublicKey !== undefined
      ? {
          status: "recorded",
          detail: "host transport public key; the private key stays on the origin host",
          value: {
            publicKey: supplied.hostPublicKey,
            ...(supplied.hostKeyId !== undefined ? { keyId: supplied.hostKeyId } : {}),
          },
        }
      : { status: "pending", detail: "supply the host transport public key when backing up for a new host" };
  const routing: BackupContextField =
    supplied?.routing !== undefined
      ? { status: "recorded", detail: "browser route to the identity edge ports", value: supplied.routing }
      : { status: "pending", detail: "supply the outer reverse proxy route and per-identity edge mapping" };
  return { ociImage, hostPublicKey, routing };
}

function openForBackup(dbPath: string | undefined): GatewayStateDb {
  if (dbPath === undefined) {
    throw new BackupError("backupController needs a stateDb or a dbPath", "BACKUP_STATE_DB");
  }
  if (!existsSync(dbPath)) throw new BackupError(`${dbPath}: state database does not exist`, "BACKUP_STATE_DB");
  try {
    return new GatewayStateDb(dbPath);
  } catch (error) {
    throw new BackupError(`${dbPath}: state database cannot be opened: ${messageOf(error)}`, "BACKUP_STATE_DB");
  }
}

function verifyStateFile(path: string, label: string, code: BackupErrorCode): StateDbVerification {
  let verification: StateDbVerification;
  try {
    verification = verifyStateDb(path);
  } catch (error) {
    throw new BackupError(`${label} ${path}: cannot be verified: ${messageOf(error)}`, code);
  }
  if (!verification.ok) {
    throw new BackupError(
      `${label} ${path}: failed verification (integrity=${verification.integrity}, schema=${verification.schemaVersion})`,
      code,
    );
  }
  return verification;
}

/**
 * Snapshots the controller state into a new backup directory: a verified SQLite copy, an optional copy of the
 * device-token hash store, and a manifest with digests, counts and the inventory. The directory must be new or empty.
 */
export function backupController(options: BackupControllerOptions): BackupResult {
  const started = performance.now();
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now) || now <= 0) {
    throw new BackupError("now must be a positive epoch millisecond", "BACKUP_STATE_DB");
  }
  if (typeof options.outDir !== "string" || options.outDir.length === 0) {
    throw new BackupError("outDir is required", "BACKUP_OUT_DIR");
  }
  const outDir = resolve(options.outDir);
  prepareEmptyDirectory(outDir);

  const createdAtIso = new Date(now).toISOString();
  const stateFileName = `${STATE_FILE_PREFIX}${createdAtIso.replace(/[:.]/g, "-")}.db`;
  const stateFile = join(outDir, stateFileName);
  const manifestPath = join(outDir, BACKUP_MANIFEST_FILE);
  const created: string[] = [];
  let owned: GatewayStateDb | null = null;

  try {
    let stateDb: GatewayStateDb;
    if (options.stateDb !== undefined) {
      stateDb = options.stateDb;
    } else {
      owned = openForBackup(options.dbPath);
      stateDb = owned;
    }

    let identityCount = 0;
    const credentialRefs: BackupCredentialRef[] = [];
    try {
      const identities = stateDb.list();
      identityCount = identities.length;
      for (const identity of identities) {
        const ref = stateDb.getCredentialRef(identity.identityId);
        if (ref === undefined) continue;
        assertNoTokenShape(ref.ciphertextRef, `credential reference for ${identity.identityId}`);
        credentialRefs.push({ identityId: ref.identityId, reference: ref.ciphertextRef, updatedAt: ref.updatedAt });
      }
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(`state database cannot be read: ${messageOf(error)}`, "BACKUP_STATE_DB");
    }

    try {
      stateDb.backupTo(stateFile);
    } catch (error) {
      throw new BackupError(`state database backup failed: ${messageOf(error)}`, "BACKUP_STATE_DB");
    }
    created.push(stateFile);
    const stateBytes = readFileSync(stateFile);
    const stateSha256 = createHash("sha256").update(stateBytes).digest("hex");
    const verification = verifyStateFile(stateFile, "state database backup", "BACKUP_VERIFY_FAILED");

    let devicesBackup: BackupDevicesFile | undefined;
    let devicesBackupFile: string | undefined;
    if (options.devicesFile !== undefined) {
      const source = resolve(options.devicesFile);
      const summary = readDevicesForBackup(source);
      const target = join(outDir, BACKUP_DEVICES_FILE);
      copyFileSync(source, target);
      setPrivateMode(target);
      created.push(target);
      const digest = fileDigest(target);
      devicesBackup = { file: BACKUP_DEVICES_FILE, bytes: digest.bytes, sha256: digest.sha256, devices: summary.devices };
      devicesBackupFile = target;
    }

    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: now,
      createdAtIso,
      files: {
        stateDb: { file: stateFileName, bytes: stateBytes.length, sha256: stateSha256, verification },
        ...(devicesBackup !== undefined ? { deviceHashes: devicesBackup } : {}),
      },
      identityCount,
      credentialRefs,
      context: buildContext(options.manifest),
      inventory: BACKUP_MANIFEST,
    };
    const manifestJson = JSON.stringify(manifest, null, 2);
    if (typeof manifestJson !== "string") {
      throw new BackupError("manifest cannot be serialised", "BACKUP_STATE_DB");
    }
    assertNoTokenShape(manifestJson, manifestPath);
    writeFileAtomic(manifestPath, `${manifestJson}\n`);
    created.push(manifestPath);

    return {
      directory: outDir,
      manifestFile: manifestPath,
      manifest,
      stateDbFile: stateFile,
      ...(devicesBackupFile !== undefined ? { devicesBackupFile } : {}),
      durationMs: elapsedMs(started),
    };
  } catch (error) {
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch {
        // already removed
      }
    }
    throw error;
  } finally {
    owned?.close();
  }
}

function resolveManifestPath(manifestFile: string | undefined, backupFile: string): string | undefined {
  if (manifestFile !== undefined) {
    const path = resolve(manifestFile);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new BackupError(`${path}: manifest file does not exist`, "RESTORE_MANIFEST");
    }
    return path;
  }
  const sibling = join(dirname(backupFile), BACKUP_MANIFEST_FILE);
  return existsSync(sibling) && statSync(sibling).isFile() ? sibling : undefined;
}

function readManifest(path: string): BackupManifest {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new BackupError(`${path}: cannot be read: ${messageOf(error)}`, "RESTORE_MANIFEST");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new BackupError(`${path}: is not valid JSON`, "RESTORE_MANIFEST");
  }
  const fail = (detail: string): never => {
    throw new BackupError(
      `${path}: not a version ${BACKUP_FORMAT_VERSION} backup manifest: ${detail}`,
      "RESTORE_MANIFEST",
    );
  };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("not an object");
  const manifest = parsed as Record<string, unknown>;
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) return fail("unsupported formatVersion");
  const files = manifest.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return fail("files missing");
  const stateDb = (files as Record<string, unknown>).stateDb;
  if (!stateDb || typeof stateDb !== "object" || Array.isArray(stateDb)) return fail("files.stateDb missing");
  const state = stateDb as Record<string, unknown>;
  if (typeof state.file !== "string" || state.file.length === 0) return fail("files.stateDb.file missing");
  if (!Number.isInteger(state.bytes) || (state.bytes as number) < 0) return fail("files.stateDb.bytes invalid");
  if (typeof state.sha256 !== "string" || !SHA256_HEX.test(state.sha256)) return fail("files.stateDb.sha256 invalid");
  const deviceHashes = (files as Record<string, unknown>).deviceHashes;
  if (deviceHashes !== undefined) {
    if (!deviceHashes || typeof deviceHashes !== "object" || Array.isArray(deviceHashes)) {
      return fail("files.deviceHashes invalid");
    }
    const devices = deviceHashes as Record<string, unknown>;
    if (typeof devices.file !== "string" || devices.file.length === 0) return fail("files.deviceHashes.file missing");
    if (!Number.isInteger(devices.bytes) || (devices.bytes as number) < 0) {
      return fail("files.deviceHashes.bytes invalid");
    }
    if (typeof devices.sha256 !== "string" || !SHA256_HEX.test(devices.sha256)) {
      return fail("files.deviceHashes.sha256 invalid");
    }
    if (!Number.isInteger(devices.devices) || (devices.devices as number) < 0) {
      return fail("files.deviceHashes.devices invalid");
    }
  }
  return manifest as unknown as BackupManifest;
}

function assertRestoreTargetFree(dbPath: string): void {
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(candidate)) {
      throw new BackupError(
        `${dbPath}: restore target already exists (${basename(candidate)}); refusing to overwrite`,
        "RESTORE_TARGET_EXISTS",
      );
    }
  }
}

interface DevicesRestorePlan {
  readonly source: string;
  readonly target: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly devices: number;
}

function planDevicesRestore(
  target: string,
  options: RestoreControllerOptions,
  backupFile: string,
  manifestPath: string | undefined,
  manifest: BackupManifest | undefined,
): DevicesRestorePlan {
  const fromManifest = manifest?.files.deviceHashes;
  const source = resolve(
    options.devicesSource ??
      (fromManifest !== undefined && manifestPath !== undefined
        ? join(dirname(manifestPath), fromManifest.file)
        : join(dirname(backupFile), BACKUP_DEVICES_FILE)),
  );
  if (!existsSync(source) || !statSync(source).isFile()) {
    throw new BackupError(`${source}: devices backup not found`, "RESTORE_DEVICES");
  }
  const digest = fileDigest(source);
  if (fromManifest !== undefined && (digest.bytes !== fromManifest.bytes || digest.sha256 !== fromManifest.sha256)) {
    throw new BackupError(
      `${source}: does not match the devices backup digest in ${manifestPath ?? "the manifest"}`,
      "RESTORE_CHECKSUM_MISMATCH",
    );
  }
  const summary = readDevicesForBackup(source);
  if (fromManifest !== undefined && summary.devices !== fromManifest.devices) {
    throw new BackupError(`${source}: devices count does not match the manifest`, "RESTORE_CHECKSUM_MISMATCH");
  }
  return { source, target, bytes: digest.bytes, sha256: digest.sha256, devices: summary.devices };
}

function readRestoredIdentities(dbPath: string): RestoredIdentity[] {
  let store: GatewayStateDb | null = null;
  try {
    store = new GatewayStateDb(dbPath);
    return store.list().map((record) => ({
      identityId: record.identityId,
      desired: record.desired,
      generation: record.generation,
      sandbox: record.sandbox,
      removed: record.removed,
      lastState: record.lastState,
    }));
  } catch (error) {
    throw new BackupError(
      `${dbPath}: restored state database cannot be read: ${messageOf(error)}`,
      "RESTORE_BACKUP_CORRUPT",
    );
  } finally {
    store?.close();
  }
}

/**
 * Restores a backup to a new host location. The target database must not exist; the backup is checked against the
 * manifest when one is present, verified with `integrity_check`, copied, verified again and read back through
 * `GatewayStateDb`, so a `Reconciler` can be given `new GatewayStateDb(dbPath)` immediately afterwards.
 */
export function restoreController(options: RestoreControllerOptions): RestoreResult {
  const started = performance.now();
  const backupFile = resolve(options.backupFile);
  const dbPath = resolve(options.dbPath);
  if (!existsSync(backupFile) || !statSync(backupFile).isFile()) {
    throw new BackupError(`${backupFile}: backup file does not exist`, "RESTORE_ARGUMENT");
  }
  if (backupFile === dbPath) {
    throw new BackupError("the restore target must be a different file from the backup", "RESTORE_ARGUMENT");
  }
  assertRestoreTargetFree(dbPath);

  const manifestPath = resolveManifestPath(options.manifestFile, backupFile);
  const manifest = manifestPath === undefined ? undefined : readManifest(manifestPath);
  if (manifest !== undefined) {
    const digest = fileDigest(backupFile);
    if (digest.bytes !== manifest.files.stateDb.bytes || digest.sha256 !== manifest.files.stateDb.sha256) {
      throw new BackupError(
        `${backupFile}: does not match the state backup digest in ${manifestPath ?? "the manifest"}`,
        "RESTORE_CHECKSUM_MISMATCH",
      );
    }
  }
  verifyStateFile(backupFile, "backup", "RESTORE_BACKUP_CORRUPT");

  let devicesPlan: DevicesRestorePlan | undefined;
  if (options.devicesFile !== undefined) {
    const target = resolve(options.devicesFile);
    if (existsSync(target)) {
      throw new BackupError(`${target}: restore target already exists; refusing to overwrite`, "RESTORE_TARGET_EXISTS");
    }
    devicesPlan = planDevicesRestore(target, options, backupFile, manifestPath, manifest);
  }

  const created: string[] = [];
  try {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    copyFileSync(backupFile, dbPath);
    created.push(dbPath);
    setPrivateMode(dbPath);
    const verification = verifyStateFile(dbPath, "restored state database", "RESTORE_BACKUP_CORRUPT");

    if (devicesPlan !== undefined) {
      mkdirSync(dirname(devicesPlan.target), { recursive: true, mode: 0o700 });
      copyFileSync(devicesPlan.source, devicesPlan.target);
      created.push(devicesPlan.target);
      setPrivateMode(devicesPlan.target);
      const digest = fileDigest(devicesPlan.target);
      if (digest.bytes !== devicesPlan.bytes || digest.sha256 !== devicesPlan.sha256) {
        throw new BackupError(
          `${devicesPlan.target}: copied device hash store does not match its source`,
          "RESTORE_DEVICES",
        );
      }
    }

    return {
      dbPath,
      identities: readRestoredIdentities(dbPath),
      verification,
      manifestChecked: manifest !== undefined,
      ...(devicesPlan !== undefined
        ? { devicesFile: devicesPlan.target, devicesRestored: devicesPlan.devices }
        : {}),
      durationMs: elapsedMs(started),
    };
  } catch (error) {
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch {
        // already removed
      }
    }
    throw error;
  }
}

/** Every regular file under `dir`, relative to it and sorted. */
export function listBackupFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(current, entry.name), relative);
      else if (entry.isFile()) found.push(relative);
    }
  };
  walk(dir, "");
  return found.sort();
}

function hasDeviceTokenShape(bytes: Buffer): boolean {
  let at = bytes.indexOf(TOKEN_PREFIX_BYTES);
  while (at !== -1) {
    const next = bytes[at + TOKEN_PREFIX_BYTES.length];
    if (next !== undefined) {
      const isBody =
        (next >= 0x30 && next <= 0x39) ||
        (next >= 0x41 && next <= 0x5a) ||
        (next >= 0x61 && next <= 0x7a) ||
        next === 0x5f ||
        next === 0x2d;
      if (isBody) return true;
    }
    at = bytes.indexOf(TOKEN_PREFIX_BYTES, at + 1);
  }
  return false;
}

/**
 * Binary-safe search of a backup directory for literal secrets and for device-token-shaped text. Used to confirm a
 * backup contains no plaintext psk, token or bridge secret.
 */
export function findPlaintextSecrets(dir: string, needles: readonly string[]): SecretScanHit[] {
  const hits: SecretScanHit[] = [];
  const encoded = needles.map((needle) => Buffer.from(needle, "utf8")).filter((bytes) => bytes.length > 0);
  for (const relative of listBackupFiles(dir)) {
    const bytes = readFileSync(join(dir, relative));
    encoded.forEach((needle, index) => {
      if (bytes.indexOf(needle) !== -1) hits.push({ file: relative, kind: "needle", needleIndex: index });
    });
    if (hasDeviceTokenShape(bytes)) hits.push({ file: relative, kind: "device-token", needleIndex: null });
  }
  return hits;
}
