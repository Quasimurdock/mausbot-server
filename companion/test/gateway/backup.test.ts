// GW-605: backup and restore drill. Every file lives in a temporary directory, every credential is a fake generated
// here, and the drill proves those fakes never appear in any backup file.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { credentialHash, keyId, psk } from "../../src/e2e/credentials.ts";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST,
  BACKUP_MANIFEST_FILE,
  BackupError,
  backupController,
  findPlaintextSecrets,
  listBackupFiles,
  RESTORE_PLAN,
  restoreController,
  type BackupManifest,
  type BackupResult,
  type RestoreResult,
} from "../../src/gateway/backup.ts";
import { provisionDevice } from "../../src/gateway/provision.ts";
import { Reconciler } from "../../src/gateway/reconcile.ts";
import { FakeSandboxProvider, sandboxName, type SandboxSpec } from "../../src/gateway/sandbox.ts";
import { GatewayStateDb, verifyStateDb } from "../../src/gateway/state-db.ts";

// Keep provisionDevice's ensureDataDir() inside a throwaway directory instead of the user's default companion dir.
const isolatedDataDir = vi.hoisted(() => {
  const base = process.env.TEMP ?? process.env.TMPDIR ?? "/tmp";
  const dir = `${base}/omb-gw-backup-data-${process.pid}-${Date.now()}`;
  process.env.OMB_COMPANION_DIR = dir;
  return dir;
});

const ALICE = "id-alice";
const BOB = "id-bob";
const CAROL = "id-carol";
const DAVE = "id-dave";

const T0 = Date.UTC(2026, 11, 25, 2, 0, 0);
const T1 = T0 + 60_000;
const T2 = T1 + 60_000;

const FAKE_BRIDGE_SECRET = "bridgeSecretRehearsal_0123456789abcdef0123456789";
const FAKE_HOST_PUBLIC_KEY = Buffer.alloc(65, 9);
const HOST_PUBLIC_KEY_B64 = FAKE_HOST_PUBLIC_KEY.toString("base64url");
const HOST_KEY_ID_B64 = keyId(FAKE_HOST_PUBLIC_KEY).toString("base64url");
const CRED_REF_ALICE = "kms://vault/omb-gw/credential-refs/id-alice";
const CRED_REF_BOB = "kms://vault/omb-gw/credential-refs/id-bob";

const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

const spec = (identityId: string, edgePort: number): SandboxSpec => ({
  identityId,
  image: "omb-gateway@sha256:1111111111111111111111111111111111111111111111111111111111111111",
  egress: { host: "10.1.53.108", port: 8810 },
  edgePort,
});

let root: string;
let oldDir: string;
let newDir: string;
let backupDir: string;
let oldDbPath: string;
let oldDevicesFile: string;
let newDbPath: string;
let newDevicesFile: string;
const opened: GatewayStateDb[] = [];

const open = (path: string, clock?: () => number): GatewayStateDb => {
  const db = new GatewayStateDb(path, clock ? { clock } : {});
  opened.push(db);
  return db;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-gw-backup-"));
  oldDir = join(root, "old-host");
  newDir = join(root, "new-host");
  backupDir = join(root, "backup");
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });
  oldDbPath = join(oldDir, "gateway-state.db");
  oldDevicesFile = join(oldDir, "devices.json");
  newDbPath = join(newDir, "gateway-state.db");
  newDevicesFile = join(newDir, "devices.json");
  opened.length = 0;
});

afterAll(() => {
  rmSync(isolatedDataDir, { recursive: true, force: true });
});

afterEach(() => {
  for (const db of opened) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  opened.length = 0;
  rmSync(root, { recursive: true, force: true });
});

interface OldHost {
  readonly provider: FakeSandboxProvider;
  readonly db: GatewayStateDb;
  readonly token: string;
  readonly pskB64: string;
  readonly pskHex: string;
  readonly bridgeSecret: string;
}

async function seedOldHost(): Promise<OldHost> {
  const now = T0;
  const clock = () => now;
  const provider = new FakeSandboxProvider();
  const db = open(oldDbPath, clock);
  const reconciler = new Reconciler({ provider, store: db, clock });

  expect(await reconciler.desiredRunning(ALICE, spec(ALICE, 8081))).toMatchObject({ action: "created", state: "running" });
  expect(await reconciler.desiredRunning(BOB, spec(BOB, 8082))).toMatchObject({ action: "created", state: "running" });
  expect(await reconciler.desiredRunning(CAROL, spec(CAROL, 8083))).toMatchObject({ action: "created", state: "running" });
  expect(await reconciler.desiredRunning(DAVE, spec(DAVE, 8084))).toMatchObject({ action: "created", state: "running" });

  expect(await reconciler.revoke(BOB)).toMatchObject({ action: "removed", desired: "revoked", state: "missing" });
  expect(await reconciler.desiredStopped(CAROL)).toMatchObject({
    action: "stopped",
    desired: "stopped",
    state: "stopped",
  });
  // DAVE is revoked in the state while its sandbox is still up on the old host: a revoke that never reconciled.
  db.revoke(DAVE, now + 1);

  db.setCredentialRef(ALICE, CRED_REF_ALICE, { now });
  db.setCredentialRef(BOB, CRED_REF_BOB, { now });
  db.appendAudit("identity_running", { generation: 1, action: "created" }, ALICE, now);
  db.appendAudit("identity_revoked", { generation: 2 }, BOB, now);

  const provisioned = provisionDevice({ name: "Rehearsal Chrome", file: oldDevicesFile, now });
  if (!provisioned.ok) throw new Error(provisioned.error);
  const token = provisioned.device.token;
  const derived = psk(credentialHash(token), keyId(FAKE_HOST_PUBLIC_KEY));

  expect(provider.names()).toEqual([sandboxName(ALICE), sandboxName(CAROL), sandboxName(DAVE)].sort());
  return {
    provider,
    db,
    token,
    pskB64: derived.toString("base64url"),
    pskHex: derived.toString("hex"),
    bridgeSecret: FAKE_BRIDGE_SECRET,
  };
}

interface Drill {
  readonly old: OldHost;
  readonly backup: BackupResult;
  readonly manifestPath: string;
  readonly manifest: BackupManifest;
  readonly stateFilePath: string;
  readonly restored: RestoreResult;
}

async function runDrill(): Promise<Drill> {
  const old = await seedOldHost();
  const backup = backupController({
    stateDb: old.db,
    devicesFile: oldDevicesFile,
    outDir: backupDir,
    now: T1,
    manifest: {
      hostPublicKey: HOST_PUBLIC_KEY_B64,
      hostKeyId: HOST_KEY_ID_B64,
      routing: { edgeHost: "127.0.0.1", route: "/id-alice" },
    },
  });
  const manifestPath = join(backupDir, BACKUP_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
  const restored = restoreController({
    backupFile: backup.stateDbFile,
    manifestFile: manifestPath,
    dbPath: newDbPath,
    devicesFile: newDevicesFile,
  });
  return { old, backup, manifestPath, manifest, stateFilePath: backup.stateDbFile, restored };
}

describe("GW-605 backupController", () => {
  it("writes a verified state backup, a manifest with digests and the inventory, and no plaintext secret", async () => {
    const old = await seedOldHost();
    const backup = backupController({
      stateDb: old.db,
      devicesFile: oldDevicesFile,
      outDir: backupDir,
      now: T1,
      manifest: {
        hostPublicKey: HOST_PUBLIC_KEY_B64,
        hostKeyId: HOST_KEY_ID_B64,
        routing: { edgeHost: "127.0.0.1", route: "/id-alice" },
      },
    });

    const manifestPath = join(backupDir, BACKUP_MANIFEST_FILE);
    expect(backup.manifestFile).toBe(manifestPath);
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
    expect(manifest.formatVersion).toBe(BACKUP_FORMAT_VERSION);
    expect(manifest.createdAt).toBe(T1);
    expect(manifest.createdAtIso).toBe(new Date(T1).toISOString());
    expect(manifest.identityCount).toBe(4);

    const statePath = join(backupDir, manifest.files.stateDb.file);
    expect(manifest.files.stateDb.file).toMatch(/^state-.*\.db$/);
    expect(existsSync(statePath)).toBe(true);
    const stateBytes = readFileSync(statePath);
    expect(manifest.files.stateDb.bytes).toBe(stateBytes.length);
    expect(manifest.files.stateDb.sha256).toBe(sha256Hex(stateBytes));
    const verification = verifyStateDb(statePath);
    expect(verification.ok).toBe(true);
    expect(verification.integrity).toBe("ok");
    expect(verification.counts.identities).toBe(4);
    expect(manifest.files.stateDb.verification).toEqual(verification);

    const devicesPath = join(backupDir, "devices.json");
    expect(existsSync(devicesPath)).toBe(true);
    const devicesText = readFileSync(devicesPath, "utf8");
    expect(devicesText).toContain(sha256Hex(old.token));
    expect(devicesText).not.toContain(old.token);
    expect(manifest.files.deviceHashes).toEqual({
      file: "devices.json",
      bytes: Buffer.byteLength(devicesText, "utf8"),
      sha256: sha256Hex(devicesText),
      devices: 1,
    });

    expect(manifest.credentialRefs).toEqual([
      { identityId: ALICE, reference: CRED_REF_ALICE, updatedAt: T0 },
      { identityId: BOB, reference: CRED_REF_BOB, updatedAt: T0 },
    ]);
    expect(manifest.context.ociImage.status).toBe("pending");
    expect(manifest.context.hostPublicKey).toMatchObject({
      status: "recorded",
      value: { publicKey: HOST_PUBLIC_KEY_B64, keyId: HOST_KEY_ID_B64 },
    });
    expect(manifest.context.routing).toMatchObject({
      status: "recorded",
      value: { edgeHost: "127.0.0.1", route: "/id-alice" },
    });
    expect(manifest.inventory).toEqual(BACKUP_MANIFEST);
    expect(manifest.inventory.backedUp.map((item) => item.id)).toEqual([
      "controller-state-db",
      "credential-refs",
      "device-token-hashes",
      "oci-image",
      "host-public-key",
      "routing-config",
    ]);
    expect(manifest.inventory.backedUp.find((item) => item.id === "oci-image")?.state).toBe("pending-gw-401");
    expect(manifest.inventory.notBackedUp.map((item) => item.id)).toEqual(
      expect.arrayContaining(["vm-memory-snapshot", "plaintext-psk", "plaintext-device-token"]),
    );
    expect(manifest.inventory.backedUp.every((item) => !item.containsSecret)).toBe(true);
    expect(manifest.inventory.notBackedUp.every((item) => item.containsSecret)).toBe(true);

    // Only the state database, the device hash store and the manifest; no WAL, snapshot or bundle.
    expect(listBackupFiles(backupDir).sort()).toEqual(
      ["devices.json", "manifest.json", manifest.files.stateDb.file].sort(),
    );

    // grep: the rehearsal's plaintext token, psk and bridge secret appear in no backup file, and no omb_-shaped token.
    const needles = [old.token, old.pskB64, old.pskHex, old.bridgeSecret];
    expect(findPlaintextSecrets(backupDir, needles)).toEqual([]);
    for (const relative of listBackupFiles(backupDir)) {
      const bytes = readFileSync(join(backupDir, relative));
      for (const secret of needles) expect(bytes.indexOf(Buffer.from(secret, "utf8"))).toBe(-1);
    }
    expect(readFileSync(manifestPath, "utf8")).not.toMatch(/omb_[A-Za-z0-9_-]/);
    expect(backup.durationMs).toBeGreaterThanOrEqual(0);
    expect(backup.durationMs).toBeLessThan(5_000);
    console.log(`[gw605] backup ${backup.durationMs} ms (${stateBytes.length} bytes state db)`);
  });

  it("refuses a non-empty output directory and leaves it untouched", async () => {
    await seedOldHost();
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "keep.txt"), "existing backup");
    let caught: unknown;
    try {
      backupController({ dbPath: oldDbPath, outDir: backupDir, now: T1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BackupError);
    expect((caught as BackupError).code).toBe("BACKUP_OUT_DIR");
    expect(readFileSync(join(backupDir, "keep.txt"), "utf8")).toBe("existing backup");
    expect(listBackupFiles(backupDir)).toEqual(["keep.txt"]);
  });

  it("refuses a devices.json that could carry a plaintext credential", () => {
    const db = open(oldDbPath, () => T0);
    db.requestRunning(ALICE, spec(ALICE, 8081), T0);

    const cases: { readonly label: string; readonly devices: unknown; readonly out: string }[] = [
      {
        label: "plaintext token field",
        devices: { devices: [{ id: "d1", tokenHash: "a".repeat(64), token: "omb_rehearsalToken0123456789abcdef" }] },
        out: join(root, "out-token-field"),
      },
      {
        label: "secret-shaped field name",
        devices: { devices: [{ id: "d1", tokenHash: "a".repeat(64), bridgeSecret: "bridgeSecretRehearsal" }] },
        out: join(root, "out-secret-field"),
      },
      {
        label: "token stored where the hash belongs",
        devices: { devices: [{ id: "d1", tokenHash: "omb_rehearsalToken0123456789abcdef" }] },
        out: join(root, "out-hash-field"),
      },
    ];
    for (const [index, item] of cases.entries()) {
      const file = join(root, `bad-devices-${index}.json`);
      writeFileSync(file, JSON.stringify(item.devices));
      let caught: unknown;
      try {
        backupController({ stateDb: db, devicesFile: file, outDir: item.out, now: T1 });
      } catch (error) {
        caught = error;
      }
      expect(caught, item.label).toBeInstanceOf(BackupError);
      expect((caught as BackupError).code, item.label).toBe("BACKUP_SECRET");
      expect(existsSync(join(item.out, BACKUP_MANIFEST_FILE)), item.label).toBe(false);
      expect(existsSync(item.out) ? listBackupFiles(item.out) : [], item.label).toEqual([]);
    }
  });

  it("snapshots an existing dbPath when no open stateDb is passed", () => {
    const db = open(oldDbPath, () => T0);
    db.requestRunning(ALICE, spec(ALICE, 8081), T0);
    db.close();
    const backup = backupController({ dbPath: oldDbPath, outDir: backupDir, now: T1 });
    expect(backup.manifest.identityCount).toBe(1);
    expect(verifyStateDb(backup.stateDbFile).counts.identities).toBe(1);
  });
});

describe("GW-605 restore drill", () => {
  it("restores every identity and its desired state onto a new host", async () => {
    const drill = await runDrill();
    const { old, restored, manifest } = drill;

    expect(restored.manifestChecked).toBe(true);
    expect(restored.verification.ok).toBe(true);
    expect(restored.dbPath).toBe(newDbPath);
    expect(restored.durationMs).toBeGreaterThanOrEqual(0);
    expect(restored.durationMs).toBeLessThan(5_000);
    expect(manifest.identityCount).toBe(4);

    const oldRows = old.db.list().map(({ identityId, desired, generation, sandbox, removed }) => ({
      identityId,
      desired,
      generation,
      sandbox,
      removed,
    }));
    const restoredRows = restored.identities.map(({ identityId, desired, generation, sandbox, removed }) => ({
      identityId,
      desired,
      generation,
      sandbox,
      removed,
    }));
    expect(restoredRows).toEqual(oldRows);
    expect(restored.identities.map((row) => [row.identityId, row.desired])).toEqual([
      [ALICE, "running"],
      [BOB, "revoked"],
      [CAROL, "stopped"],
      [DAVE, "revoked"],
    ]);

    expect(restored.devicesFile).toBe(newDevicesFile);
    expect(restored.devicesRestored).toBe(1);
    const restoredDevices = readFileSync(newDevicesFile, "utf8");
    expect(restoredDevices).toBe(readFileSync(oldDevicesFile, "utf8"));
    expect(restoredDevices).toContain(sha256Hex(old.token));
    expect(restoredDevices).not.toContain(old.token);

    // The copied file opens directly with GatewayStateDb and keeps specs, identity rows and credential references.
    const reopened = open(newDbPath, () => T2);
    expect(reopened.list()).toHaveLength(4);
    expect(reopened.get(ALICE)?.spec).toEqual(spec(ALICE, 8081));
    expect(reopened.get(BOB)).toMatchObject({ desired: "revoked", removed: true, edge: null });
    expect(reopened.get(DAVE)).toMatchObject({ desired: "revoked", removed: false });
    expect(reopened.get(CAROL)).toMatchObject({ desired: "stopped", lastState: "stopped" });
    expect(reopened.getCredentialRef(ALICE)?.ciphertextRef).toBe(CRED_REF_ALICE);
    console.log(`[gw605] restore ${restored.durationMs} ms`);
  });

  it("reconciles the restored host onto fresh sandboxes, removes revoked identities and stays idempotent", async () => {
    const drill = await runDrill();
    const { old } = drill;

    const newProvider = new FakeSandboxProvider();
    // A sandbox named for a revoked identity is already on the new host's provider (for example a migrated VM):
    // reconcile must remove it rather than leave it running.
    await newProvider.ensure(spec(DAVE, 8084));
    newProvider.calls.length = 0;
    const newDb = open(newDbPath, () => T2);
    // The snapshot still records the old host's observation; the new Reconciler must not treat it as a sandbox.
    expect(newDb.get(ALICE)?.edge).toEqual({ host: "127.0.0.1", port: 8081 });
    expect(newDb.get(CAROL)?.lastState).toBe("stopped");
    const reconciler = new Reconciler({ provider: newProvider, store: newDb, clock: () => T2 });

    const oldCallsBefore = old.provider.calls.length;
    const firstPass = await reconciler.reconcileOnce();
    const entryFor = (identityId: string) => firstPass.find((entry) => entry.identityId === identityId);

    expect(entryFor(ALICE)).toMatchObject({ desired: "running", action: "created", state: "running", failures: 0 });
    expect(entryFor(BOB)).toMatchObject({ desired: "revoked", action: "none", state: "missing" });
    expect(entryFor(CAROL)).toMatchObject({ desired: "stopped", action: "none", state: "missing" });
    expect(entryFor(DAVE)).toMatchObject({ desired: "revoked", action: "removed", state: "missing" });

    // The running identity gets exactly one fresh sandbox on the new host; nothing else is started or resurrected.
    expect(newProvider.names()).toEqual([sandboxName(ALICE)]);
    expect(newProvider.calls.filter((call) => call.op === "ensure")).toEqual([
      { op: "ensure", name: sandboxName(ALICE) },
    ]);
    for (const identityId of [BOB, CAROL, DAVE]) {
      expect(newProvider.calls.filter((call) => call.name === sandboxName(identityId) && call.op === "ensure")).toEqual(
        [],
      );
    }
    expect(newProvider.calls.filter((call) => call.name === sandboxName(DAVE) && call.op === "remove")).toHaveLength(1);
    expect(new Set(newProvider.names()).size).toBe(newProvider.names().length);

    expect(newDb.get(ALICE)).toMatchObject({
      desired: "running",
      generation: 1,
      lastState: "running",
      edge: { host: "127.0.0.1", port: 8081 },
      removed: false,
    });
    expect(newDb.get(CAROL)).toMatchObject({ desired: "stopped", lastState: "missing", edge: null });
    expect(newDb.get(BOB)).toMatchObject({ desired: "revoked", removed: true, edge: null });
    expect(newDb.get(DAVE)).toMatchObject({ desired: "revoked", removed: true, edge: null });

    // The restored world never touched the old host's provider: its sandboxes are not adopted or trusted.
    expect(old.provider.calls.length).toBe(oldCallsBefore);
    expect(old.provider.names()).toEqual([sandboxName(ALICE), sandboxName(CAROL), sandboxName(DAVE)].sort());

    // A second pass is idempotent: only inspect calls, no create/start/stop/remove, no duplicate sandbox.
    const beforeSecond = newProvider.calls.length;
    const secondPass = await reconciler.reconcileOnce();
    expect(secondPass.find((entry) => entry.identityId === ALICE)).toMatchObject({
      action: "running",
      state: "running",
    });
    expect(secondPass.filter((entry) => entry.identityId !== ALICE).every((entry) => entry.action === "none")).toBe(
      true,
    );
    const secondCalls = newProvider.calls.slice(beforeSecond);
    expect(secondCalls.length).toBeGreaterThan(0);
    expect(secondCalls.every((call) => call.op === "inspect")).toBe(true);
    expect(newProvider.names()).toEqual([sandboxName(ALICE)]);
    expect(newProvider.calls.filter((call) => call.op === "ensure")).toHaveLength(1);

    // Single-host drill: the old host is decommissioned separately; cross-host dual-active still needs GW-604 fencing.
    for (const name of old.provider.names()) await old.provider.remove(name);
    expect(old.provider.names()).toEqual([]);
    console.log(
      `[gw605] backup ${drill.backup.durationMs} ms, restore ${drill.restored.durationMs} ms, pass ${firstPass.length} identities`,
    );
  });
});

describe("GW-605 restore boundaries", () => {
  it("refuses to restore over an existing database and leaves it untouched", async () => {
    const old = await seedOldHost();
    const backup = backupController({ stateDb: old.db, outDir: backupDir, now: T1 });
    writeFileSync(newDbPath, "existing database placeholder");
    let caught: unknown;
    try {
      restoreController({ backupFile: backup.stateDbFile, dbPath: newDbPath });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BackupError);
    expect((caught as BackupError).code).toBe("RESTORE_TARGET_EXISTS");
    expect(readFileSync(newDbPath, "utf8")).toBe("existing database placeholder");
  });

  it("rejects a corrupt or tampered backup and leaves no target behind", async () => {
    const drill = await runDrill();

    // A damaged file with no manifest beside it is caught by SQLite verification.
    const corruptDir = join(root, "corrupt");
    mkdirSync(corruptDir, { recursive: true });
    const corrupt = join(corruptDir, "state-broken.db");
    writeFileSync(corrupt, "this is not a sqlite database\n");
    const corruptTarget = join(newDir, "not-created-corrupt.db");
    let corruptError: unknown;
    try {
      restoreController({ backupFile: corrupt, dbPath: corruptTarget });
    } catch (error) {
      corruptError = error;
    }
    expect(corruptError).toBeInstanceOf(BackupError);
    expect((corruptError as BackupError).code).toBe("RESTORE_BACKUP_CORRUPT");
    expect(existsSync(corruptTarget)).toBe(false);

    // A tampered file beside the manifest fails the digest check before it is copied.
    const tamperedDir = join(root, "tampered");
    mkdirSync(tamperedDir, { recursive: true });
    const tamperedBytes = readFileSync(drill.stateFilePath);
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
    const tampered = join(tamperedDir, "state-tampered.db");
    const tamperedManifest = join(tamperedDir, BACKUP_MANIFEST_FILE);
    writeFileSync(tampered, tamperedBytes);
    writeFileSync(tamperedManifest, readFileSync(drill.manifestPath));
    const tamperedTarget = join(newDir, "not-created-tampered.db");
    let tamperedError: unknown;
    try {
      restoreController({ backupFile: tampered, manifestFile: tamperedManifest, dbPath: tamperedTarget });
    } catch (error) {
      tamperedError = error;
    }
    expect(tamperedError).toBeInstanceOf(BackupError);
    expect((tamperedError as BackupError).code).toBe("RESTORE_CHECKSUM_MISMATCH");
    expect(existsSync(tamperedTarget)).toBe(false);

    // A tampered devices.json fails its manifest digest and creates neither the database nor the devices target.
    const devicesBackup = join(backupDir, "devices.json");
    writeFileSync(devicesBackup, `${readFileSync(devicesBackup, "utf8")}\n`);
    const devicesTarget = join(newDir, "devices-tampered.json");
    const dbTarget = join(newDir, "not-created-devices.db");
    let devicesError: unknown;
    try {
      restoreController({
        backupFile: drill.stateFilePath,
        manifestFile: drill.manifestPath,
        dbPath: dbTarget,
        devicesFile: devicesTarget,
      });
    } catch (error) {
      devicesError = error;
    }
    expect(devicesError).toBeInstanceOf(BackupError);
    expect((devicesError as BackupError).code).toBe("RESTORE_CHECKSUM_MISMATCH");
    expect(existsSync(dbTarget)).toBe(false);
    expect(existsSync(devicesTarget)).toBe(false);
  });

  it("labels the GW-402 and GW-604 restore steps as pending", () => {
    const byId = new Map(RESTORE_PLAN.map((step) => [step.id, step]));
    expect(byId.get("verify-and-restore-state")?.status).toBe("implemented");
    expect(byId.get("restore-device-hashes")?.status).toBe("implemented");
    expect(byId.get("reconcile-empty-sandboxes")?.status).toBe("implemented");
    expect(byId.get("remove-revoked")?.status).toBe("implemented");
    expect(byId.get("inject-enrollment-bundle")?.status).toBe("pending-gw-402");
    expect(byId.get("connect-by-epoch")?.status).toBe("pending-gw-604");
    expect(BACKUP_MANIFEST.backedUp.find((item) => item.id === "oci-image")?.state).toBe("pending-gw-401");
    expect(BACKUP_MANIFEST.notBackedUp.find((item) => item.id === "vm-memory-snapshot")?.detail).toContain("psk");
  });
});
