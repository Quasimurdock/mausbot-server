// GW-601: durable single-host state for the web gateway controller, on Node's built-in `node:sqlite`.
//
// One SQLite file keeps what the controller must not lose when it restarts: identities and their desired state, the
// last observed sandbox state, leases (GW-603), credential ciphertext references and an audit log.
// Nothing stored here is a secret. A credential is an opaque reference into a secret store; every path that could
// carry free text runs a guard that refuses token- or psk-shaped content before it reaches SQLite.
//
// Writes run inside a `BEGIN IMMEDIATE` transaction and every UPDATE carries the row revision (and generation) it
// read in its WHERE clause. Two connections (or two controller processes) that start from the same snapshot cannot
// silently overwrite each other: the later writer gets `StateConflictError` and the first value stays.
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DATA_DIR, FILE_MODE } from "../state.ts";
import {
  normalizeSpec,
  validateSpec,
  type DesiredIdentity,
  type DesiredState,
  type DesiredStateBackend,
} from "./reconcile.ts";
import type { SandboxLimits } from "./limits.ts";
import { sandboxName, type SandboxSpec, type SandboxState } from "./sandbox.ts";

export const SCHEMA_VERSION = 1;
export const DEFAULT_STATE_DB_FILE = join(DATA_DIR, "gateway-state.db");

const DESIRED_STATES: readonly DesiredState[] = ["running", "stopped", "revoked"];
const SANDBOX_STATES: readonly SandboxState[] = ["missing", "stopped", "starting", "running", "failed"];
const TABLE_NAMES = ["identities", "observed", "leases", "credential_refs", "audit"] as const;

export class StateDbError extends Error {
  readonly code: string;
  constructor(message: string, code = "STATE_DB") {
    super(message);
    this.name = "StateDbError";
    this.code = code;
  }
}

/** A conditional write found the row in a state other than the snapshot it was based on. Nothing was overwritten. */
export class StateConflictError extends StateDbError {
  readonly identityId: string;
  constructor(identityId: string, detail: string) {
    super(`state conflict for ${identityId}: ${detail}`, "STATE_CONFLICT");
    this.name = "StateConflictError";
    this.identityId = identityId;
  }
}

/** A write was refused because the text looks like a token, psk or other credential rather than a reference. */
export class StateSecretError extends StateDbError {
  readonly what: string;
  constructor(what: string, detail: string) {
    super(`refusing to store secret-like material in ${what}: ${detail}`, "STATE_SECRET");
    this.name = "StateSecretError";
    this.what = what;
  }
}

const TOKEN_PREFIX = /omb_[A-Za-z0-9_-]/;
const SECRET_WORDS = /psk|secret|token|password|passwd|bearer|authorization/i;

function assertNoTokenPrefix(text: string, what: string): void {
  if (TOKEN_PREFIX.test(text)) throw new StateSecretError(what, "value matches the device token prefix");
}

function assertSecretFree(text: string, what: string): void {
  if (TOKEN_PREFIX.test(text) || SECRET_WORDS.test(text)) {
    throw new StateSecretError(what, "value matches a token prefix or a secret keyword");
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface GatewayStateDbOptions {
  readonly clock?: () => number;
  /** How long a connection waits for another connection's write lock, in ms. */
  readonly busyTimeoutMs?: number;
}

/** What a compare-and-set caller read before it decided to write. Either field may be given; both is stricter. */
export interface ExpectedStateVersion {
  readonly generation?: number;
  readonly revision?: number;
}

export interface StateLease {
  readonly identityId: string;
  readonly ownerHost: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly updatedAt: number;
}

export interface StateCredentialRef {
  readonly identityId: string;
  readonly ciphertextRef: string;
  readonly updatedAt: number;
}

export interface StateAuditEntry {
  readonly id: number;
  readonly at: number;
  readonly event: string;
  readonly identityId: string | null;
  readonly detail: Record<string, unknown>;
}

export interface StateDbVerification {
  readonly ok: boolean;
  readonly integrity: string;
  readonly schemaVersion: number;
  readonly counts: Readonly<Record<string, number>>;
}

type Row = Record<string, unknown>;

interface IdentityValues {
  readonly desired: DesiredState;
  readonly generation: number;
  readonly sandboxName: string;
  readonly specJson: string | null;
  readonly failures: number;
  readonly nextAttemptAt: number;
  readonly removed: 0 | 1;
  readonly lastState: SandboxState | null;
  readonly edgeHost: string | null;
  readonly edgePort: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
  readonly reconciledAt: number;
}

interface IdentityRow extends IdentityValues {
  readonly identityId: string;
  readonly revision: number;
  readonly createdAt: number;
}

interface PersistedRow {
  readonly revision: number;
  readonly generation: number;
  readonly fingerprint: string;
}

const readString = (value: unknown): string | null => (typeof value === "string" ? value : null);
const readInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseSpec(raw: unknown, identityId: string): SandboxSpec | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const egress = r.egress as Record<string, unknown> | undefined;
  if (!egress || typeof egress !== "object") return null;
  const spec: SandboxSpec = {
    identityId: typeof r.identityId === "string" ? r.identityId : identityId,
    image: typeof r.image === "string" ? r.image : "",
    egress: {
      host: typeof egress.host === "string" ? egress.host : "",
      port: typeof egress.port === "number" ? egress.port : 0,
    },
    edgePort: typeof r.edgePort === "number" ? r.edgePort : 0,
    ...(typeof r.cpus === "number" ? { cpus: r.cpus } : {}),
    ...(typeof r.memoryMb === "number" ? { memoryMb: r.memoryMb } : {}),
    ...(r.limits !== undefined ? { limits: r.limits as SandboxLimits } : {}),
  };
  try {
    return validateSpec(identityId, spec);
  } catch {
    return null;
  }
}

function parseSpecJson(raw: string, identityId: string): SandboxSpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseSpec(parsed, identityId);
}

function parseIdentityRow(raw: Row, file: string): IdentityRow {
  const bad = (): never => {
    throw new StateDbError(`${file}: has an identity row that cannot be understood`);
  };
  const identityId = readString(raw.identity_id);
  if (identityId === null || identityId.length === 0) return bad();
  const desired = readString(raw.desired);
  if (desired === null || !DESIRED_STATES.includes(desired as DesiredState)) return bad();
  const generation = readInteger(raw.generation);
  if (generation === null || generation < 0) return bad();
  const sandbox = readString(raw.sandbox_name);
  if (sandbox === null || sandbox.length === 0) return bad();
  let specJson: string | null = null;
  if (raw.spec_json !== null) {
    specJson = readString(raw.spec_json);
    if (specJson === null || parseSpecJson(specJson, identityId) === null) return bad();
  }
  const failures = readInteger(raw.failures);
  if (failures === null || failures < 0) return bad();
  const nextAttemptAt = readInteger(raw.next_attempt_at);
  if (nextAttemptAt === null) return bad();
  const removed = readInteger(raw.removed);
  if (removed !== 0 && removed !== 1) return bad();
  let lastState: SandboxState | null = null;
  if (raw.last_state !== null) {
    const value = readString(raw.last_state);
    if (value === null || !SANDBOX_STATES.includes(value as SandboxState)) return bad();
    lastState = value as SandboxState;
  }
  let edgeHost: string | null = null;
  let edgePort: number | null = null;
  if (raw.edge_host !== null || raw.edge_port !== null) {
    const host = readString(raw.edge_host);
    const port = readInteger(raw.edge_port);
    if (host === null || host.length === 0 || port === null || port < 1 || port > 65535) return bad();
    edgeHost = host;
    edgePort = port;
  }
  let lastError: string | null = null;
  if (raw.last_error !== null) {
    lastError = readString(raw.last_error);
    if (lastError === null) return bad();
  }
  const revision = readInteger(raw.revision);
  if (revision === null || revision < 1) return bad();
  const createdAt = readInteger(raw.created_at);
  const updatedAt = readInteger(raw.updated_at);
  const reconciledAt = readInteger(raw.reconciled_at);
  if (createdAt === null || updatedAt === null || reconciledAt === null) return bad();
  return {
    identityId,
    desired: desired as DesiredState,
    generation,
    sandboxName: sandbox,
    specJson,
    failures,
    nextAttemptAt,
    removed,
    lastState,
    edgeHost,
    edgePort,
    lastError,
    revision,
    createdAt,
    updatedAt,
    reconciledAt,
  };
}

function valuesFromRow(row: IdentityRow): IdentityValues {
  return {
    desired: row.desired,
    generation: row.generation,
    sandboxName: row.sandboxName,
    specJson: row.specJson,
    failures: row.failures,
    nextAttemptAt: row.nextAttemptAt,
    removed: row.removed,
    lastState: row.lastState,
    edgeHost: row.edgeHost,
    edgePort: row.edgePort,
    lastError: row.lastError,
    updatedAt: row.updatedAt,
    reconciledAt: row.reconciledAt,
  };
}

function recordFromRow(row: IdentityRow): DesiredIdentity {
  const spec = row.specJson === null ? undefined : (parseSpecJson(row.specJson, row.identityId) ?? undefined);
  return {
    identityId: row.identityId,
    desired: row.desired,
    generation: row.generation,
    sandbox: row.sandboxName,
    ...(spec ? { spec } : {}),
    failures: row.failures,
    nextAttemptAt: row.nextAttemptAt,
    removed: row.removed === 1,
    lastState: row.lastState,
    edge: row.edgeHost !== null && row.edgePort !== null ? { host: row.edgeHost, port: row.edgePort } : null,
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    updatedAt: row.updatedAt,
    reconciledAt: row.reconciledAt,
  };
}

function valuesFromRecord(record: DesiredIdentity, file: string): IdentityValues {
  if (typeof record.identityId !== "string" || record.identityId.length === 0) {
    throw new StateDbError(`${file}: identity row has no identity id`);
  }
  if (!DESIRED_STATES.includes(record.desired)) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an unknown desired state`);
  }
  if (!Number.isInteger(record.generation) || record.generation < 0) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an invalid generation`);
  }
  if (typeof record.sandbox !== "string" || record.sandbox.length === 0) {
    throw new StateDbError(`${file}: identity ${record.identityId} has no sandbox name`);
  }
  let specJson: string | null = null;
  if (record.spec !== undefined) {
    let normalized: SandboxSpec;
    try {
      normalized = validateSpec(record.identityId, record.spec);
    } catch (error) {
      throw new StateDbError(`${file}: identity ${record.identityId} has an invalid sandbox spec: ${messageOf(error)}`);
    }
    specJson = JSON.stringify(normalized);
    assertNoTokenPrefix(specJson, "identities.spec_json");
  }
  if (!Number.isInteger(record.failures) || record.failures < 0) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an invalid failure count`);
  }
  if (typeof record.nextAttemptAt !== "number" || !Number.isFinite(record.nextAttemptAt)) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an invalid next attempt time`);
  }
  if (record.lastState !== null && !SANDBOX_STATES.includes(record.lastState)) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an invalid observed state`);
  }
  const edge = record.edge;
  if (
    edge !== null &&
    (typeof edge.host !== "string" ||
      edge.host.length === 0 ||
      !Number.isInteger(edge.port) ||
      edge.port < 1 ||
      edge.port > 65535)
  ) {
    throw new StateDbError(`${file}: identity ${record.identityId} has an invalid edge endpoint`);
  }
  if (record.lastError !== undefined) {
    if (typeof record.lastError !== "string") {
      throw new StateDbError(`${file}: identity ${record.identityId} has an invalid last error`);
    }
    assertNoTokenPrefix(record.lastError, "identities.last_error");
  }
  if (!Number.isFinite(record.updatedAt) || !Number.isFinite(record.reconciledAt)) {
    throw new StateDbError(`${file}: identity ${record.identityId} has invalid timestamps`);
  }
  return {
    desired: record.desired,
    generation: record.generation,
    sandboxName: record.sandbox,
    specJson,
    failures: record.failures,
    nextAttemptAt: record.nextAttemptAt,
    removed: record.removed ? 1 : 0,
    lastState: record.lastState,
    edgeHost: edge ? edge.host : null,
    edgePort: edge ? edge.port : null,
    lastError: record.lastError ?? null,
    updatedAt: record.updatedAt,
    reconciledAt: record.reconciledAt,
  };
}

function resetAttempts(record: DesiredIdentity): void {
  record.failures = 0;
  record.nextAttemptAt = 0;
  record.edge = null;
  delete record.lastError;
}

function freshRecord(identityId: string, desired: DesiredState, now: number, spec?: SandboxSpec): DesiredIdentity {
  return {
    identityId,
    desired,
    generation: 1,
    sandbox: sandboxName(identityId),
    ...(spec ? { spec } : {}),
    failures: 0,
    nextAttemptAt: 0,
    removed: false,
    lastState: null,
    edge: null,
    updatedAt: now,
    reconciledAt: 0,
  };
}

function assertCredentialReference(ref: string, file: string): void {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 512) {
    throw new StateDbError(`${file}: credential reference must be 1..512 characters`);
  }
  if (hasControlCharacter(ref) || /\s/.test(ref)) {
    throw new StateDbError(`${file}: credential reference must not contain whitespace or control characters`);
  }
  assertSecretFree(ref, "credential_refs.ciphertext_ref");
}

type Migration = (db: DatabaseSync) => void;

const MIGRATIONS: readonly Migration[] = [
  (db) => {
    db.exec(`
      CREATE TABLE identities (
        identity_id     TEXT PRIMARY KEY NOT NULL,
        desired         TEXT NOT NULL CHECK (desired IN ('running', 'stopped', 'revoked')),
        generation      INTEGER NOT NULL CHECK (generation >= 0),
        sandbox_name    TEXT NOT NULL,
        spec_json       TEXT,
        failures        INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        removed         INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
        last_state      TEXT CHECK (last_state IS NULL OR last_state IN ('missing', 'stopped', 'starting', 'running', 'failed')),
        edge_host       TEXT,
        edge_port       INTEGER CHECK (edge_port IS NULL OR (edge_port >= 1 AND edge_port <= 65535)),
        last_error      TEXT,
        revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        reconciled_at   INTEGER NOT NULL DEFAULT 0,
        CHECK ((edge_host IS NULL) = (edge_port IS NULL))
      );

      CREATE TABLE observed (
        identity_id TEXT PRIMARY KEY NOT NULL REFERENCES identities(identity_id) ON DELETE CASCADE,
        state       TEXT NOT NULL CHECK (state IN ('missing', 'stopped', 'starting', 'running', 'failed')),
        edge_host   TEXT,
        edge_port   INTEGER,
        observed_at INTEGER NOT NULL,
        CHECK ((edge_host IS NULL) = (edge_port IS NULL))
      );

      CREATE TABLE leases (
        identity_id TEXT PRIMARY KEY NOT NULL REFERENCES identities(identity_id) ON DELETE CASCADE,
        owner_host  TEXT NOT NULL,
        epoch       INTEGER NOT NULL CHECK (epoch >= 1),
        expires_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE credential_refs (
        identity_id    TEXT PRIMARY KEY NOT NULL REFERENCES identities(identity_id) ON DELETE CASCADE,
        ciphertext_ref TEXT NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      CREATE TABLE audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        at          INTEGER NOT NULL,
        event       TEXT NOT NULL,
        identity_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX audit_identity_at ON audit (identity_id, at);
    `);
  },
];

/**
 * The SQLite desired-state store. It implements `DesiredStateBackend`, so `Reconciler` can be given one instead of
 * the JSON file, and it additionally keeps observed state, leases, credential references and the audit log.
 */
export class GatewayStateDb implements DesiredStateBackend {
  readonly file: string;
  private readonly db: DatabaseSync;
  private readonly clock: () => number;
  private readonly records = new Map<string, DesiredIdentity>();
  private readonly persisted = new Map<string, PersistedRow>();
  private closed = false;

  constructor(file: string = DEFAULT_STATE_DB_FILE, options: GatewayStateDbOptions = {}) {
    this.file = file;
    this.clock = options.clock ?? (() => Date.now());
    if (file !== ":memory:") {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      } catch (error) {
        throw new StateDbError(`${file}: cannot create its directory: ${messageOf(error)}`);
      }
    }
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(file, { timeout: options.busyTimeoutMs ?? 5_000 });
    } catch (error) {
      throw new StateDbError(`${file}: cannot be opened: ${messageOf(error)}`);
    }
    this.db = db;
    try {
      this.configure();
      this.migrate();
      this.loadAll();
      this.lockDownPermissions();
    } catch (error) {
      try {
        db.close();
      } catch {
        // keep the original error
      }
      if (error instanceof StateDbError) throw error;
      throw new StateDbError(`${file}: cannot be used: ${messageOf(error)}`);
    }
  }

  private configure(): void {
    if (this.file !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA synchronous = FULL");
  }

  private lockDownPermissions(): void {
    if (this.file === ":memory:") return;
    try {
      chmodSync(this.file, FILE_MODE);
    } catch {
      // Windows does not expose POSIX modes; the data directory is still 0700.
    }
  }

  private readUserVersion(): number {
    const row = this.db.prepare("PRAGMA user_version").get() as Row | undefined;
    const version = readInteger(row?.user_version);
    if (version === null || version < 0) {
      throw new StateDbError(`${this.file}: cannot read the schema version`);
    }
    return version;
  }

  private migrate(): void {
    const found = this.readUserVersion();
    if (found > SCHEMA_VERSION) {
      throw new StateDbError(
        `${this.file}: schema version ${found} is newer than this controller supports (${SCHEMA_VERSION}); refusing to open`,
      );
    }
    if (found === SCHEMA_VERSION) return;
    this.transaction(() => {
      const current = this.readUserVersion();
      if (current > SCHEMA_VERSION) {
        throw new StateDbError(`${this.file}: schema version ${current} is newer than ${SCHEMA_VERSION}`);
      }
      for (let version = current; version < SCHEMA_VERSION; version += 1) {
        MIGRATIONS[version](this.db);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  private loadAll(): void {
    this.records.clear();
    this.persisted.clear();
    const rows = this.db.prepare("SELECT * FROM identities ORDER BY identity_id").all();
    for (const raw of rows) {
      const row = parseIdentityRow(raw as Row, this.file);
      const record = recordFromRow(row);
      this.records.set(record.identityId, record);
      this.persisted.set(record.identityId, {
        revision: row.revision,
        generation: row.generation,
        fingerprint: JSON.stringify(valuesFromRow(row)),
      });
    }
  }

  /** Re-reads every row, discarding local unsaved changes. Useful after a conflict. */
  reload(): void {
    this.assertOpen();
    this.loadAll();
  }

  list(): DesiredIdentity[] {
    this.assertOpen();
    return [...this.records.values()].sort((a, b) => a.identityId.localeCompare(b.identityId));
  }

  get(identityId: string): DesiredIdentity | undefined {
    this.assertOpen();
    return this.records.get(identityId);
  }

  /**
   * Persists every in-memory row whose fields changed since it was read. Each row is written with a compare-and-set
   * on the revision and generation this connection loaded, so a row another connection already changed raises
   * `StateConflictError` and nothing is overwritten.
   */
  save(): void {
    this.assertOpen();
    const pending: {
      readonly identityId: string;
      readonly values: IdentityValues;
      readonly fingerprint: string;
      readonly expected: { readonly revision: number; readonly generation: number };
    }[] = [];
    for (const record of this.records.values()) {
      const values = valuesFromRecord(record, this.file);
      const fingerprint = JSON.stringify(values);
      const known = this.persisted.get(record.identityId);
      if (known && known.fingerprint === fingerprint) continue;
      pending.push({
        identityId: record.identityId,
        values,
        fingerprint,
        expected: known
          ? { revision: known.revision, generation: known.generation }
          : { revision: 0, generation: 0 },
      });
    }
    if (pending.length === 0) return;
    const now = this.clock();
    const written = this.transaction(() =>
      pending.map((write) => ({
        write,
        revision: this.writeIdentity(write.identityId, write.values, write.expected, now),
      })),
    );
    for (const item of written) {
      this.persisted.set(item.write.identityId, {
        revision: item.revision,
        generation: item.write.values.generation,
        fingerprint: item.write.fingerprint,
      });
    }
  }

  requestRunning(identityId: string, spec: SandboxSpec, now = this.clock()): DesiredIdentity {
    this.assertOpen();
    const normalized = validateSpec(identityId, spec);
    return this.mutateWish(identityId, now, (existing) => {
      if (!existing) return freshRecord(identityId, "running", now, normalized);
      const sameWish =
        existing.desired === "running" &&
        existing.spec !== undefined &&
        JSON.stringify(normalizeSpec(existing.spec)) === JSON.stringify(normalized);
      if (sameWish) return existing;
      existing.desired = "running";
      existing.spec = normalized;
      existing.generation += 1;
      existing.removed = false;
      resetAttempts(existing);
      existing.updatedAt = now;
      return existing;
    });
  }

  requestStopped(identityId: string, now = this.clock()): DesiredIdentity {
    this.assertOpen();
    return this.mutateWish(identityId, now, (existing) => {
      if (!existing) return freshRecord(identityId, "stopped", now);
      if (existing.desired === "stopped") return existing;
      existing.desired = "stopped";
      existing.generation += 1;
      resetAttempts(existing);
      existing.updatedAt = now;
      return existing;
    });
  }

  revoke(identityId: string, now = this.clock()): DesiredIdentity {
    this.assertOpen();
    return this.mutateWish(identityId, now, (existing) => {
      if (!existing) return freshRecord(identityId, "revoked", now);
      if (existing.desired === "revoked") return existing;
      existing.desired = "revoked";
      existing.generation += 1;
      existing.removed = false;
      resetAttempts(existing);
      existing.updatedAt = now;
      return existing;
    });
  }

  /**
   * Applies `mutate` to the row read from the database only if it still matches `expected` (generation, revision or
   * both). Throws `StateConflictError` when the row is missing or either value differs; the stored row is untouched.
   */
  compareAndSet(
    identityId: string,
    expected: ExpectedStateVersion,
    mutate: (record: DesiredIdentity) => void,
    now = this.clock(),
  ): DesiredIdentity {
    this.assertOpen();
    if (expected.generation === undefined && expected.revision === undefined) {
      throw new StateDbError(`${this.file}: compareAndSet needs an expected generation or revision`);
    }
    const outcome = this.transaction(() => {
      const row = this.readRow(identityId);
      if (!row) throw new StateConflictError(identityId, "identity row is missing");
      if (expected.generation !== undefined && row.generation !== expected.generation) {
        throw new StateConflictError(
          identityId,
          `generation ${row.generation} does not match expected ${expected.generation}`,
        );
      }
      if (expected.revision !== undefined && row.revision !== expected.revision) {
        throw new StateConflictError(identityId, `revision ${row.revision} does not match expected ${expected.revision}`);
      }
      const record = recordFromRow(row);
      mutate(record);
      const values = valuesFromRecord(record, this.file);
      const fingerprint = JSON.stringify(values);
      if (fingerprint === JSON.stringify(valuesFromRow(row))) {
        return { record, revision: row.revision, generation: row.generation, fingerprint };
      }
      const revision = this.writeIdentity(
        identityId,
        values,
        { revision: row.revision, generation: row.generation },
        now,
      );
      return { record, revision, generation: values.generation, fingerprint };
    });
    this.remember(outcome);
    return outcome.record;
  }

  getLease(identityId: string): StateLease | undefined {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT identity_id, owner_host, epoch, expires_at, updated_at FROM leases WHERE identity_id = ?")
      .get(identityId) as Row | undefined;
    if (!row) return undefined;
    const ownerHost = readString(row.owner_host);
    const epoch = readInteger(row.epoch);
    const expiresAt = readInteger(row.expires_at);
    const updatedAt = readInteger(row.updated_at);
    if (ownerHost === null || epoch === null || expiresAt === null || updatedAt === null) {
      throw new StateDbError(`${this.file}: lease row cannot be understood`);
    }
    return { identityId, ownerHost, epoch, expiresAt, updatedAt };
  }

  /** Stores a lease whose epoch is exactly one above the stored one (1 when there is none). */
  putLease(identityId: string, ownerHost: string, epoch: number, expiresAt: number, now = this.clock()): StateLease {
    this.assertOpen();
    if (typeof ownerHost !== "string" || ownerHost.length === 0) {
      throw new StateDbError(`${this.file}: lease owner_host must not be empty`);
    }
    if (!Number.isInteger(epoch) || epoch < 1) {
      throw new StateDbError(`${this.file}: lease epoch must be a positive integer`);
    }
    if (!Number.isFinite(expiresAt)) {
      throw new StateDbError(`${this.file}: lease expires_at must be finite`);
    }
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 AS present FROM identities WHERE identity_id = ?").get(identityId) === undefined) {
        throw new StateDbError(`${this.file}: lease for unknown identity ${identityId}`);
      }
      const current = this.db.prepare("SELECT epoch FROM leases WHERE identity_id = ?").get(identityId) as Row | undefined;
      const currentEpoch = current ? (readInteger(current.epoch) ?? 0) : 0;
      if (epoch !== currentEpoch + 1) {
        throw new StateConflictError(identityId, `lease epoch must be ${currentEpoch + 1}, got ${epoch}`);
      }
      if (current) {
        const result = this.db
          .prepare(
            "UPDATE leases SET owner_host = ?, epoch = ?, expires_at = ?, updated_at = ? WHERE identity_id = ? AND epoch = ?",
          )
          .run(ownerHost, epoch, expiresAt, now, identityId, currentEpoch);
        if (Number(result.changes) !== 1) throw new StateConflictError(identityId, "lease row changed concurrently");
      } else {
        const result = this.db
          .prepare(
            "INSERT INTO leases (identity_id, owner_host, epoch, expires_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(identity_id) DO NOTHING",
          )
          .run(identityId, ownerHost, epoch, expiresAt, now);
        if (Number(result.changes) !== 1) throw new StateConflictError(identityId, "lease row already exists");
      }
      return { identityId, ownerHost, epoch, expiresAt, updatedAt: now };
    });
  }

  /**
   * Applies `decide` to the stored lease inside one `BEGIN IMMEDIATE` transaction, so two connections racing on the
   * same identity are serialised by SQLite's write lock and the loser's `decide` sees the row the winner committed.
   * A row may keep its epoch only for the same owner (renewal) or advance it by exactly one (takeover); a first row
   * must be epoch 1. Returning null leaves the row unchanged.
   */
  updateLease(
    identityId: string,
    decide: (current: StateLease | undefined) => StateLease | null,
  ): StateLease | undefined {
    this.assertOpen();
    return this.transaction(() => {
      const current = this.getLease(identityId);
      const next = decide(current);
      if (next === null) return current;
      if (next.identityId !== identityId) {
        throw new StateDbError(`${this.file}: lease write belongs to a different identity`);
      }
      if (typeof next.ownerHost !== "string" || next.ownerHost.length === 0) {
        throw new StateDbError(`${this.file}: lease owner_host must not be empty`);
      }
      if (!Number.isInteger(next.epoch) || next.epoch < 1) {
        throw new StateDbError(`${this.file}: lease epoch must be a positive integer`);
      }
      if (!Number.isFinite(next.expiresAt)) {
        throw new StateDbError(`${this.file}: lease expires_at must be finite`);
      }
      if (!Number.isFinite(next.updatedAt)) {
        throw new StateDbError(`${this.file}: lease updated_at must be finite`);
      }
      if (!current) {
        if (next.epoch !== 1) {
          throw new StateConflictError(identityId, `first lease epoch must be 1, got ${next.epoch}`);
        }
        if (this.db.prepare("SELECT 1 AS present FROM identities WHERE identity_id = ?").get(identityId) === undefined) {
          throw new StateDbError(`${this.file}: lease for unknown identity ${identityId}`);
        }
        const result = this.db
          .prepare(
            "INSERT INTO leases (identity_id, owner_host, epoch, expires_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(identity_id) DO NOTHING",
          )
          .run(identityId, next.ownerHost, next.epoch, next.expiresAt, next.updatedAt);
        if (Number(result.changes) !== 1) throw new StateConflictError(identityId, "lease row already exists");
        return { ...next };
      }
      if (next.epoch === current.epoch && next.ownerHost !== current.ownerHost) {
        throw new StateConflictError(identityId, "lease epoch must advance when the owner changes");
      }
      if (next.epoch !== current.epoch && next.epoch !== current.epoch + 1) {
        throw new StateConflictError(identityId, `lease epoch must be ${current.epoch} or ${current.epoch + 1}, got ${next.epoch}`);
      }
      const result = this.db
        .prepare(
          "UPDATE leases SET owner_host = ?, epoch = ?, expires_at = ?, updated_at = ? WHERE identity_id = ? AND owner_host = ? AND epoch = ?",
        )
        .run(next.ownerHost, next.epoch, next.expiresAt, next.updatedAt, identityId, current.ownerHost, current.epoch);
      if (Number(result.changes) !== 1) throw new StateConflictError(identityId, "lease row changed concurrently");
      return { ...next };
    });
  }

  deleteLease(identityId: string, epoch?: number): boolean {
    this.assertOpen();
    const result =
      epoch === undefined
        ? this.db.prepare("DELETE FROM leases WHERE identity_id = ?").run(identityId)
        : this.db.prepare("DELETE FROM leases WHERE identity_id = ? AND epoch = ?").run(identityId, epoch);
    return Number(result.changes) === 1;
  }

  /** Stores an opaque reference to ciphertext held elsewhere. A token- or psk-shaped string is refused. */
  setCredentialRef(
    identityId: string,
    ciphertextRef: string,
    options: { readonly expectedRef?: string | null; readonly now?: number } = {},
  ): StateCredentialRef {
    this.assertOpen();
    assertCredentialReference(ciphertextRef, this.file);
    const now = options.now ?? this.clock();
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 AS present FROM identities WHERE identity_id = ?").get(identityId) === undefined) {
        throw new StateDbError(`${this.file}: credential reference for unknown identity ${identityId}`);
      }
      const existing = this.db
        .prepare("SELECT ciphertext_ref FROM credential_refs WHERE identity_id = ?")
        .get(identityId) as Row | undefined;
      const current = existing ? readString(existing.ciphertext_ref) : null;
      if (options.expectedRef !== undefined && current !== options.expectedRef) {
        throw new StateConflictError(identityId, "credential reference does not match the expected one");
      }
      if (existing) {
        const result = this.db
          .prepare(
            "UPDATE credential_refs SET ciphertext_ref = ?, updated_at = ? WHERE identity_id = ? AND ciphertext_ref = ?",
          )
          .run(ciphertextRef, now, identityId, current ?? "");
        if (Number(result.changes) !== 1) {
          throw new StateConflictError(identityId, "credential reference changed concurrently");
        }
      } else {
        const result = this.db
          .prepare(
            "INSERT INTO credential_refs (identity_id, ciphertext_ref, updated_at) VALUES (?, ?, ?) ON CONFLICT(identity_id) DO NOTHING",
          )
          .run(identityId, ciphertextRef, now);
        if (Number(result.changes) !== 1) {
          throw new StateConflictError(identityId, "credential reference already exists");
        }
      }
      return { identityId, ciphertextRef, updatedAt: now };
    });
  }

  getCredentialRef(identityId: string): StateCredentialRef | undefined {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT ciphertext_ref, updated_at FROM credential_refs WHERE identity_id = ?")
      .get(identityId) as Row | undefined;
    if (!row) return undefined;
    const ciphertextRef = readString(row.ciphertext_ref);
    const updatedAt = readInteger(row.updated_at);
    if (ciphertextRef === null || updatedAt === null) {
      throw new StateDbError(`${this.file}: credential reference row cannot be understood`);
    }
    return { identityId, ciphertextRef, updatedAt };
  }

  /** Appends a secret-free audit event. Detail text that looks like a token, psk or other credential is refused. */
  appendAudit(
    event: string,
    detail: Record<string, unknown> = {},
    identityId: string | null = null,
    at = this.clock(),
  ): number {
    this.assertOpen();
    if (typeof event !== "string" || event.length === 0 || event.length > 200) {
      throw new StateDbError(`${this.file}: audit event must be 1..200 characters`);
    }
    if (hasControlCharacter(event)) {
      throw new StateDbError(`${this.file}: audit event must be printable`);
    }
    assertNoTokenPrefix(event, "audit.event");
    let detailJson: string;
    try {
      const serialized = JSON.stringify(detail);
      if (typeof serialized !== "string") throw new Error("not JSON");
      detailJson = serialized;
    } catch {
      throw new StateDbError(`${this.file}: audit detail must be JSON-serialisable`);
    }
    assertSecretFree(detailJson, "audit.detail_json");
    const result = this.db
      .prepare("INSERT INTO audit (at, event, identity_id, detail_json) VALUES (?, ?, ?, ?)")
      .run(at, event, identityId, detailJson);
    return Number(result.lastInsertRowid);
  }

  listAudit(limit = 100): StateAuditEntry[] {
    this.assertOpen();
    if (!Number.isInteger(limit) || limit < 1) {
      throw new StateDbError(`${this.file}: audit limit must be a positive integer`);
    }
    const rows = this.db
      .prepare("SELECT id, at, event, identity_id, detail_json FROM audit ORDER BY id LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => {
      const id = readInteger(row.id);
      const at = readInteger(row.at);
      const event = readString(row.event);
      const identityId = row.identity_id === null ? null : readString(row.identity_id);
      const detailJson = readString(row.detail_json);
      if (
        id === null ||
        at === null ||
        event === null ||
        detailJson === null ||
        (row.identity_id !== null && identityId === null)
      ) {
        throw new StateDbError(`${this.file}: audit row cannot be understood`);
      }
      let detail: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(detailJson);
        detail = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      } catch {
        throw new StateDbError(`${this.file}: audit row detail is not JSON`);
      }
      return { id, at, event, identityId, detail };
    });
  }

  /** Writes a consistent, compact copy of the database with `VACUUM INTO`; the copy needs no WAL or journal file. */
  backupTo(path: string): void {
    this.assertOpen();
    if (path === this.file) {
      throw new StateDbError(`${this.file}: backup target is the database itself`);
    }
    if (existsSync(path)) {
      throw new StateDbError(`${this.file}: backup target ${path} already exists`);
    }
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      this.db.prepare("VACUUM INTO ?").run(path);
    } catch (error) {
      throw new StateDbError(`${this.file}: backup to ${path} failed: ${messageOf(error)}`);
    }
    try {
      chmodSync(path, FILE_MODE);
    } catch {
      // Windows does not expose POSIX modes; the data directory is still 0700.
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new StateDbError(`${this.file}: database is closed`);
  }

  private transaction<T>(work: () => T): T {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw new StateDbError(`${this.file}: could not start a write transaction: ${messageOf(error)}`);
    }
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the transaction may already be gone
      }
      throw error;
    }
  }

  private readRow(identityId: string): IdentityRow | undefined {
    const raw = this.db.prepare("SELECT * FROM identities WHERE identity_id = ?").get(identityId);
    return raw === undefined ? undefined : parseIdentityRow(raw as Row, this.file);
  }

  private mutateWish(
    identityId: string,
    now: number,
    change: (existing: DesiredIdentity | undefined) => DesiredIdentity,
  ): DesiredIdentity {
    const outcome = this.transaction(() => {
      const row = this.readRow(identityId);
      const next = change(row ? recordFromRow(row) : undefined);
      const values = valuesFromRecord(next, this.file);
      const fingerprint = JSON.stringify(values);
      if (row && fingerprint === JSON.stringify(valuesFromRow(row))) {
        return { record: next, revision: row.revision, generation: row.generation, fingerprint };
      }
      const revision = this.writeIdentity(
        identityId,
        values,
        { revision: row?.revision ?? 0, generation: row?.generation ?? 0 },
        now,
      );
      return { record: next, revision, generation: values.generation, fingerprint };
    });
    this.remember(outcome);
    return outcome.record;
  }

  private remember(outcome: {
    readonly record: DesiredIdentity;
    readonly revision: number;
    readonly generation: number;
    readonly fingerprint: string;
  }): void {
    this.records.set(outcome.record.identityId, outcome.record);
    this.persisted.set(outcome.record.identityId, {
      revision: outcome.revision,
      generation: outcome.generation,
      fingerprint: outcome.fingerprint,
    });
  }

  private writeIdentity(
    identityId: string,
    values: IdentityValues,
    expected: { readonly revision: number; readonly generation: number },
    now: number,
  ): number {
    if (expected.revision === 0) {
      const result = this.db
        .prepare(
          `INSERT INTO identities (
             identity_id, desired, generation, sandbox_name, spec_json, failures, next_attempt_at, removed,
             last_state, edge_host, edge_port, last_error, revision, created_at, updated_at, reconciled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(identity_id) DO NOTHING`,
        )
        .run(
          identityId,
          values.desired,
          values.generation,
          values.sandboxName,
          values.specJson,
          values.failures,
          values.nextAttemptAt,
          values.removed,
          values.lastState,
          values.edgeHost,
          values.edgePort,
          values.lastError,
          now,
          values.updatedAt,
          values.reconciledAt,
        );
      if (Number(result.changes) !== 1) {
        throw new StateConflictError(identityId, "identity row already exists");
      }
      this.writeObserved(identityId, values);
      return 1;
    }
    const result = this.db
      .prepare(
        `UPDATE identities SET
           desired = ?, generation = ?, sandbox_name = ?, spec_json = ?, failures = ?, next_attempt_at = ?,
           removed = ?, last_state = ?, edge_host = ?, edge_port = ?, last_error = ?, updated_at = ?,
           reconciled_at = ?, revision = revision + 1
         WHERE identity_id = ? AND revision = ? AND generation = ?`,
      )
      .run(
        values.desired,
        values.generation,
        values.sandboxName,
        values.specJson,
        values.failures,
        values.nextAttemptAt,
        values.removed,
        values.lastState,
        values.edgeHost,
        values.edgePort,
        values.lastError,
        values.updatedAt,
        values.reconciledAt,
        identityId,
        expected.revision,
        expected.generation,
      );
    if (Number(result.changes) !== 1) {
      const exists =
        this.db.prepare("SELECT 1 AS present FROM identities WHERE identity_id = ?").get(identityId) !== undefined;
      throw new StateConflictError(
        identityId,
        exists ? `row revision ${expected.revision} is stale` : "identity row is missing",
      );
    }
    this.writeObserved(identityId, values);
    return expected.revision + 1;
  }

  private writeObserved(identityId: string, values: IdentityValues): void {
    if (values.lastState === null) return;
    const observedAt = values.reconciledAt > 0 ? values.reconciledAt : values.updatedAt;
    this.db
      .prepare(
        `INSERT INTO observed (identity_id, state, edge_host, edge_port, observed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(identity_id) DO UPDATE SET
           state = excluded.state,
           edge_host = excluded.edge_host,
           edge_port = excluded.edge_port,
           observed_at = excluded.observed_at`,
      )
      .run(identityId, values.lastState, values.edgeHost, values.edgePort, observedAt);
  }
}

/**
 * Opens a state database (typically a backup made with `backupTo`) read-only, runs `PRAGMA integrity_check` and
 * reports the schema version and row counts. Throws `StateDbError` when the file cannot be opened or queried.
 */
export function verifyStateDb(path: string): StateDbVerification {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
    const checks = db.prepare("PRAGMA integrity_check").all() as Row[];
    const integrity = checks.map((row) => String(row.integrity_check ?? "")).join("; ");
    const versionRow = db.prepare("PRAGMA user_version").get() as Row | undefined;
    const schemaVersion = readInteger(versionRow?.user_version) ?? -1;
    const present = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((row) =>
        String(row.name ?? ""),
      ),
    );
    const counts: Record<string, number> = {};
    for (const table of TABLE_NAMES) {
      if (!present.has(table)) {
        counts[table] = 0;
        continue;
      }
      const countRow = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as Row | undefined;
      counts[table] = readInteger(countRow?.total) ?? 0;
    }
    return { ok: integrity === "ok" && schemaVersion === SCHEMA_VERSION, integrity, schemaVersion, counts };
  } catch (error) {
    if (error instanceof StateDbError) throw error;
    throw new StateDbError(`${path}: cannot be verified: ${messageOf(error)}`);
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  }
}
