// GW-405: single-host reconcile — make what is running match what was asked for, with no person in the loop.
//
// The desired state is a small JSON file: one row per web identity with the state it should be in, a generation that
// goes up every time that wish changes, and the non-secret spec needed to (re)create its sandbox. No secret is here:
// the enrollment bundle is injected only after the sandbox exists (GW-402).
//
// One pass looks at each identity and does the smallest thing that closes the gap:
//   running, edge answering   → nothing
//   running, no edge port     → remove it (a VM that never published its port will not start to); next attempt rebuilds
//   starting                  → nothing yet; it may still come up
//   stopped / crashed         → ensure() starts it on the same disk
//   failed / missing          → ensure() creates it
// A failure costs an exponentially growing wait (1 s, 2 s, 4 s … capped at 60 s) and is counted, so a broken runtime is
// retried, not hammered. A revoked identity is removed and never ensured again, even after the controller restarts.
// Two passes can overlap; a per-identity lock makes the second wait and then look again instead of starting two VMs.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DATA_DIR, writeFileAtomic } from "../state.ts";
import { shortLabel } from "./status.ts";
import { parseSandboxLimits, resolveSandboxLimits, type SandboxLimits } from "./limits.ts";
import {
  egressRules,
  sandboxName,
  type SandboxEndpoint,
  type SandboxInfo,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from "./sandbox.ts";

export type DesiredState = "running" | "stopped" | "revoked";

/** One row of the persisted desired state. Nothing in it is secret — see the header. */
export interface DesiredIdentity {
  readonly identityId: string;
  desired: DesiredState;
  /** Increases whenever `desired` (or the spec behind it) changes; a pass that started under an older value is void. */
  generation: number;
  readonly sandbox: string;
  /** Absent only for an identity that was stopped or revoked before it was ever started. */
  spec?: SandboxSpec;
  /** Consecutive failed attempts; reset by any good pass. */
  failures: number;
  /** Epoch ms before which no new attempt is made after a failure; 0 when there is nothing to wait for. */
  nextAttemptAt: number;
  /** A revoked identity whose sandbox has been confirmed removed; later passes leave it alone. */
  removed: boolean;
  lastState: SandboxState | null;
  /** Where the edge port answers on this host once the sandbox is running; null otherwise. */
  edge: SandboxEndpoint | null;
  /** Secret-free reason for the last failure, for the operator log. */
  lastError?: string;
  /** Last change of the wish. */
  updatedAt: number;
  /** Last reconcile attempt. */
  reconciledAt: number;
}

export class DesiredStateError extends Error {
  readonly file: string;
  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.name = "DesiredStateError";
    this.file = file;
  }
}

/**
 * The contract `Reconciler` needs from wherever the desired state lives: the JSON file (`DesiredStateStore`) by
 * default, or the SQLite state database (`GatewayStateDb`, GW-601). A store hands out mutable rows, the caller
 * changes them in place, and `save()` persists whatever changed; a store with a second writer may refuse `save()`
 * with its own conflict error instead of overwriting.
 */
export interface DesiredStateBackend {
  list(): DesiredIdentity[];
  get(identityId: string): DesiredIdentity | undefined;
  save(): void;
  requestRunning(identityId: string, spec: SandboxSpec, now?: number): DesiredIdentity;
  requestStopped(identityId: string, now?: number): DesiredIdentity;
  revoke(identityId: string, now?: number): DesiredIdentity;
}

const DESIRED: readonly string[] = ["running", "stopped", "revoked"];
const STATES: readonly string[] = ["missing", "stopped", "starting", "running", "failed"];

const isPort = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;

/** The spec as it is stored and compared: fixed keys, no extra fields, no secrets. */
export function normalizeSpec(spec: SandboxSpec): SandboxSpec {
  return {
    identityId: spec.identityId,
    image: spec.image,
    egress: { host: spec.egress.host, port: spec.egress.port },
    edgePort: spec.edgePort,
    ...(spec.cpus !== undefined ? { cpus: spec.cpus } : {}),
    ...(spec.memoryMb !== undefined ? { memoryMb: spec.memoryMb } : {}),
    ...(spec.limits !== undefined ? { limits: resolveSandboxLimits(spec.limits) } : {}),
  };
}

/** Throws on a spec a sandbox could never be built from; the message names the field, never a value. */
export function validateSpec(identityId: string, spec: SandboxSpec): SandboxSpec {
  if (spec.identityId !== identityId) throw new Error("sandbox spec belongs to a different identity");
  if (typeof spec.image !== "string" || spec.image.trim().length === 0) throw new Error("sandbox spec needs an image");
  if (!isPort(spec.edgePort)) throw new Error("sandbox spec needs an edge port between 1 and 65535");
  // egressRules refuses an empty host or a port outside 1..65535.
  egressRules(spec);
  if (spec.cpus !== undefined && !(Number.isFinite(spec.cpus) && spec.cpus > 0)) {
    throw new Error("sandbox spec cpus must be positive");
  }
  if (spec.memoryMb !== undefined && !(Number.isFinite(spec.memoryMb) && spec.memoryMb > 0)) {
    throw new Error("sandbox spec memoryMb must be positive");
  }
  if (spec.limits !== undefined) {
    return normalizeSpec({ ...spec, limits: parseSandboxLimits(spec.limits) });
  }
  return normalizeSpec(spec);
}

function parseSpec(raw: unknown, identityId: string): SandboxSpec | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const egress = r.egress as Record<string, unknown> | undefined;
  if (!egress || typeof egress !== "object") return null;
  const spec: SandboxSpec = {
    identityId: typeof r.identityId === "string" ? r.identityId : identityId,
    image: typeof r.image === "string" ? r.image : "",
    egress: { host: typeof egress.host === "string" ? egress.host : "", port: isPort(egress.port) ? egress.port : 0 },
    edgePort: isPort(r.edgePort) ? r.edgePort : 0,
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

function parseEdge(raw: unknown): SandboxEndpoint | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.host !== "string" || r.host.length === 0 || !isPort(r.port)) return null;
  return { host: r.host, port: r.port };
}

function parseRecord(raw: unknown): DesiredIdentity | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.identityId !== "string" || r.identityId.length === 0) return null;
  if (typeof r.desired !== "string" || !DESIRED.includes(r.desired)) return null;
  if (typeof r.generation !== "number" || !Number.isInteger(r.generation) || r.generation < 0) return null;
  const identityId = r.identityId;
  const spec = r.spec === undefined ? undefined : parseSpec(r.spec, identityId);
  if (r.spec !== undefined && spec === null) return null;
  const failures =
    typeof r.failures === "number" && Number.isInteger(r.failures) && r.failures >= 0 ? r.failures : 0;
  return {
    identityId,
    desired: r.desired as DesiredState,
    generation: r.generation,
    sandbox: sandboxName(identityId),
    ...(spec ? { spec } : {}),
    failures,
    nextAttemptAt: typeof r.nextAttemptAt === "number" && Number.isFinite(r.nextAttemptAt) ? r.nextAttemptAt : 0,
    removed: r.removed === true,
    lastState: typeof r.lastState === "string" && STATES.includes(r.lastState) ? (r.lastState as SandboxState) : null,
    edge: parseEdge(r.edge),
    ...(typeof r.lastError === "string" ? { lastError: r.lastError } : {}),
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    reconciledAt: typeof r.reconciledAt === "number" ? r.reconciledAt : 0,
  };
}

/**
 * The desired state on disk. A file that cannot be read as one is refused, not replaced with an empty map: starting
 * empty would silently forget every running identity, and the reconcile loop would then do nothing about VMs that are
 * still up. Same rule as the provisioning CLI applies to devices.json.
 */
export class DesiredStateStore implements DesiredStateBackend {
  readonly file: string;
  private readonly records = new Map<string, DesiredIdentity>();

  constructor(file: string = join(DATA_DIR, "gateway-desired.json")) {
    this.file = file;
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new DesiredStateError(this.file, `could not be read: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new DesiredStateError(this.file, "is not valid JSON; refusing to start from an empty desired state");
    }
    const list = (parsed as { identities?: unknown } | null)?.identities;
    const version = (parsed as { version?: unknown } | null)?.version;
    if (version !== 1 || !Array.isArray(list)) {
      throw new DesiredStateError(this.file, "is not a version 1 desired-state file");
    }
    for (const item of list) {
      const record = parseRecord(item);
      if (!record) throw new DesiredStateError(this.file, "has an identity row that cannot be understood");
      this.records.set(record.identityId, record);
    }
  }

  list(): DesiredIdentity[] {
    return [...this.records.values()].sort((a, b) => a.identityId.localeCompare(b.identityId));
  }

  get(identityId: string): DesiredIdentity | undefined {
    return this.records.get(identityId);
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, identities: this.list() }, null, 2));
  }

  /** Wants this identity running under this spec. A repeat of the same wish changes nothing. */
  requestRunning(identityId: string, spec: SandboxSpec, now = Date.now()): DesiredIdentity {
    const normalized = validateSpec(identityId, spec);
    const existing = this.records.get(identityId);
    if (!existing) {
      const record = this.create(identityId, "running", now, normalized);
      this.records.set(identityId, record);
      this.save();
      return record;
    }
    const sameWish =
      existing.desired === "running" &&
      existing.spec !== undefined &&
      JSON.stringify(normalizeSpec(existing.spec)) === JSON.stringify(normalized);
    if (sameWish) return existing;
    existing.desired = "running";
    existing.spec = normalized;
    existing.generation += 1;
    existing.removed = false;
    this.resetAttempts(existing);
    existing.updatedAt = now;
    this.save();
    return existing;
  }

  /** Wants this identity stopped: nothing is started for it again until it is requested running. */
  requestStopped(identityId: string, now = Date.now()): DesiredIdentity {
    const existing = this.records.get(identityId);
    if (!existing) {
      const record = this.create(identityId, "stopped", now);
      this.records.set(identityId, record);
      this.save();
      return record;
    }
    if (existing.desired === "stopped") return existing;
    existing.desired = "stopped";
    existing.generation += 1;
    this.resetAttempts(existing);
    existing.updatedAt = now;
    this.save();
    return existing;
  }

  /** Revoked for good: the sandbox is removed and reconcile never ensures it again. */
  revoke(identityId: string, now = Date.now()): DesiredIdentity {
    const existing = this.records.get(identityId);
    if (!existing) {
      const record = this.create(identityId, "revoked", now);
      record.spec = undefined;
      this.records.set(identityId, record);
      this.save();
      return record;
    }
    if (existing.desired === "revoked") return existing;
    existing.desired = "revoked";
    existing.generation += 1;
    existing.removed = false;
    this.resetAttempts(existing);
    existing.updatedAt = now;
    this.save();
    return existing;
  }

  private create(identityId: string, desired: DesiredState, now: number, spec?: SandboxSpec): DesiredIdentity {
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

  private resetAttempts(record: DesiredIdentity): void {
    record.failures = 0;
    record.nextAttemptAt = 0;
    record.edge = null;
    delete record.lastError;
  }
}

export type ReconcileAction =
  | "running"
  | "created"
  | "started"
  | "recreated"
  | "starting"
  | "stopped"
  | "removed"
  | "none"
  | "backoff"
  | "failed"
  | "superseded";

export interface ReconcileEntry {
  readonly identityId: string;
  readonly desired: DesiredState;
  readonly generation: number;
  readonly action: ReconcileAction;
  readonly state: SandboxState | null;
  readonly failures: number;
  /** Set only after a failure: when the next attempt is allowed. */
  readonly nextAttemptAt: number | null;
  readonly error?: string;
}

export interface ReconcileOptions {
  readonly provider: SandboxProvider;
  readonly store?: DesiredStateBackend;
  readonly clock?: () => number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly log?: (event: string, fields?: Record<string, unknown>) => void;
  /** Called after every pass with the entry; `LifecycleAuditor.reconcile` maps lifecycle actions to audit rows. */
  readonly audit?: (entry: ReconcileEntry) => void;
}

export const DEFAULT_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_DELAY_MS = 60_000;

/** 1×, 2×, 4× … the base, never above the cap. Deterministic: no jitter, so an operator can predict the next try. */
export function backoffDelay(failures: number, baseMs = DEFAULT_BASE_DELAY_MS, maxMs = DEFAULT_MAX_DELAY_MS): number {
  const exponent = Math.max(0, Math.trunc(failures) - 1);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

interface Token {
  readonly identityId: string;
  readonly desired: DesiredState;
  readonly generation: number;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Reconciler {
  readonly store: DesiredStateBackend;
  private readonly provider: SandboxProvider;
  private readonly clock: () => number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;
  private readonly audit: ((entry: ReconcileEntry) => void) | null;
  private readonly locks = new Map<string, Promise<ReconcileEntry>>();
  private timer: NodeJS.Timeout | null = null;
  private looping = false;

  constructor(options: ReconcileOptions) {
    this.provider = options.provider;
    this.store = options.store ?? new DesiredStateStore();
    this.clock = options.clock ?? (() => Date.now());
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.log = options.log ?? (() => {});
    this.audit = options.audit ?? null;
  }

  /** Persists the wish that this identity runs under `spec`, then makes one reconcile attempt for it. */
  desiredRunning(identityId: string, spec: SandboxSpec): Promise<ReconcileEntry> {
    this.store.requestRunning(identityId, spec, this.clock());
    return this.reconcile(identityId);
  }

  /** Persists the wish that this identity is stopped, then makes one attempt (stopping it if it is up). */
  desiredStopped(identityId: string): Promise<ReconcileEntry> {
    this.store.requestStopped(identityId, this.clock());
    return this.reconcile(identityId);
  }

  /** Revokes the identity, removes its sandbox and leaves it revoked. */
  revoke(identityId: string): Promise<ReconcileEntry> {
    this.store.revoke(identityId, this.clock());
    return this.reconcile(identityId);
  }

  /** One pass for one identity. Passes for the same identity never overlap: the second waits and then looks again. */
  reconcile(identityId: string): Promise<ReconcileEntry> {
    return this.serialized(identityId, () => this.reconcileNow(identityId));
  }

  /**
   * Rebuilds one identity's sandbox from `spec` for an image upgrade or rollback: whatever sandbox exists is stopped
   * and removed first, then the wish is pointed at `spec` and one pass starts the replacement. Serialized with every
   * other pass for that identity, and a revoked or stopped identity is left alone rather than resurrected.
   */
  replaceSandbox(identityId: string, spec: SandboxSpec): Promise<ReconcileEntry> {
    return this.serialized(identityId, async () => {
      const current = this.store.get(identityId);
      if (!current) {
        return { identityId, desired: "stopped", generation: 0, action: "none", state: null, failures: 0, nextAttemptAt: null };
      }
      if (current.desired !== "running") return this.entry(current, "none");
      const normalized = validateSpec(identityId, spec);
      const name = sandboxName(identityId);
      const existing = await this.provider.inspect(name);
      if (existing.state !== "missing") {
        if (existing.state === "running" || existing.state === "starting") await this.provider.stop(name);
        await this.provider.remove(name);
      }
      const latest = this.store.get(identityId);
      if (!latest) {
        return { identityId, desired: "stopped", generation: 0, action: "none", state: null, failures: 0, nextAttemptAt: null };
      }
      if (latest.desired !== "running") return this.entry(latest, "none");
      this.store.requestRunning(identityId, normalized, this.clock());
      return this.reconcileNow(identityId);
    });
  }

  private serialized(identityId: string, run: () => Promise<ReconcileEntry>): Promise<ReconcileEntry> {
    const previous = this.locks.get(identityId) ?? Promise.resolve<ReconcileEntry | null>(null);
    const pass = previous.catch(() => null).then(run);
    this.locks.set(identityId, pass);
    const release = () => {
      if (this.locks.get(identityId) === pass) this.locks.delete(identityId);
    };
    pass.then(release, release);
    return pass;
  }

  /** One pass over every identity in the desired state. */
  async reconcileOnce(): Promise<ReconcileEntry[]> {
    return Promise.all(this.store.list().map((record) => this.reconcile(record.identityId)));
  }

  /**
   * Repeats `reconcileOnce` every `intervalMs`, waiting for each pass to finish before scheduling the next, so a slow
   * create can never stack passes behind itself. The first pass starts immediately.
   */
  startLoop(intervalMs = 5_000): void {
    if (this.looping) return;
    this.looping = true;
    const schedule = () => {
      if (!this.looping) return;
      this.timer = setTimeout(() => {
        void this.tick().then(schedule);
      }, intervalMs);
    };
    void this.tick().then(schedule);
  }

  stopLoop(): void {
    this.looping = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    try {
      await this.reconcileOnce();
    } catch (error) {
      this.log("reconcile_error", { detail: reason(error) });
    }
  }

  private tokenOf(record: DesiredIdentity): Token {
    return { identityId: record.identityId, desired: record.desired, generation: record.generation };
  }

  /** True when the wish changed while this pass was waiting on the provider: the pass must not record its outcome. */
  private stale(token: Token): boolean {
    const current = this.store.get(token.identityId);
    return !current || current.generation !== token.generation || current.desired !== token.desired;
  }

  private async reconcileNow(identityId: string): Promise<ReconcileEntry> {
    const entry = await this.attempt(identityId);
    this.log("reconcile", {
      identity: shortLabel(entry.identityId),
      generation: entry.generation,
      desired: entry.desired,
      action: entry.action,
      state: entry.state,
      failures: entry.failures,
      ...(entry.nextAttemptAt !== null ? { nextAttemptAt: entry.nextAttemptAt } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    });
    if (this.audit) {
      try {
        this.audit(entry);
      } catch {
        // An audit sink failing must not break the reconcile loop.
      }
    }
    return entry;
  }

  private async attempt(identityId: string): Promise<ReconcileEntry> {
    const record = this.store.get(identityId);
    if (!record) {
      return { identityId, desired: "revoked", generation: 0, action: "none", state: null, failures: 0, nextAttemptAt: null };
    }
    const token = this.tokenOf(record);
    try {
      if (record.desired === "revoked") return await this.reconcileRevoked(record, token);
      if (record.desired === "stopped") return await this.reconcileStopped(record, token);
      return await this.reconcileRunning(record, token);
    } catch (error) {
      return this.fail(token, record.lastState, `unexpected: ${reason(error)}`);
    }
  }

  private async reconcileRevoked(record: DesiredIdentity, token: Token): Promise<ReconcileEntry> {
    if (record.removed) return this.entry(record, "none");
    try {
      await this.provider.remove(record.sandbox);
    } catch (error) {
      return this.fail(token, record.lastState, `remove failed: ${reason(error)}`);
    }
    const current = this.current(token);
    if (!current) return this.superseded(token);
    current.removed = true;
    current.failures = 0;
    current.nextAttemptAt = 0;
    current.lastState = "missing";
    current.edge = null;
    delete current.lastError;
    current.reconciledAt = this.clock();
    this.store.save();
    return this.entry(current, "removed");
  }

  private async reconcileStopped(record: DesiredIdentity, token: Token): Promise<ReconcileEntry> {
    let info: SandboxInfo;
    try {
      info = await this.provider.inspect(record.sandbox);
    } catch (error) {
      return this.fail(token, record.lastState, `inspect failed: ${reason(error)}`);
    }
    let current = this.current(token);
    if (!current) return this.superseded(token);
    if (info.state === "running" || info.state === "starting") {
      try {
        await this.provider.stop(record.sandbox);
      } catch (error) {
        return this.fail(token, info.state, `stop failed: ${reason(error)}`);
      }
      current = this.current(token);
      if (!current) return this.superseded(token);
      current.failures = 0;
      current.nextAttemptAt = 0;
      delete current.lastError;
      current.lastState = "stopped";
      current.edge = null;
      current.reconciledAt = this.clock();
      this.store.save();
      return this.entry(current, "stopped");
    }
    // Nothing is running: record what is there. A stopped identity is neither started nor rebuilt.
    current.failures = 0;
    current.nextAttemptAt = 0;
    delete current.lastError;
    current.lastState = info.state;
    current.edge = null;
    current.reconciledAt = this.clock();
    this.store.save();
    return this.entry(current, "none");
  }

  private async reconcileRunning(record: DesiredIdentity, token: Token): Promise<ReconcileEntry> {
    const now = this.clock();
    if (record.failures > 0 && record.nextAttemptAt > now) return this.entry(record, "backoff");
    // Without a spec nothing can be created or restarted; say so without asking the provider anything.
    if (!record.spec) return this.fail(token, record.lastState, "no sandbox spec recorded for this identity");

    let info: SandboxInfo;
    try {
      info = await this.provider.inspect(record.sandbox);
    } catch (error) {
      return this.fail(token, null, `inspect failed: ${reason(error)}`);
    }
    if (this.stale(token)) return this.superseded(token);
    const before = info.state;

    if (before === "running") {
      if (info.edge) return this.succeed(token, info.edge, "running");
      // Up, but its edge port never came: this VM is not going to start answering on its own. Take it away; the
      // attempt after the backoff wait creates a fresh one.
      try {
        await this.provider.remove(record.sandbox);
      } catch (error) {
        return this.fail(token, "running", `${info.detail ?? "edge port not published"}; remove failed: ${reason(error)}`);
      }
      return this.fail(token, "missing", info.detail ?? "edge port not published");
    }

    if (before === "starting") {
      const current = this.current(token);
      if (!current) return this.superseded(token);
      current.lastState = "starting";
      current.edge = null;
      current.reconciledAt = this.clock();
      this.store.save();
      return this.entry(current, "starting");
    }

    let after: SandboxInfo;
    try {
      after = await this.provider.ensure(record.spec);
    } catch (error) {
      return this.fail(token, before, `ensure failed: ${reason(error)}`);
    }
    if (this.stale(token)) return this.superseded(token);
    const action: ReconcileAction = before === "missing" ? "created" : before === "stopped" ? "started" : "recreated";
    if (after.state === "running" && after.edge) return this.succeed(token, after.edge, action);
    return this.fail(token, after.state, after.detail ?? `sandbox is ${after.state} after ${action}`);
  }

  private succeed(token: Token, edge: SandboxEndpoint, action: ReconcileAction): ReconcileEntry {
    const current = this.current(token);
    if (!current) return this.superseded(token);
    current.failures = 0;
    current.nextAttemptAt = 0;
    delete current.lastError;
    current.lastState = "running";
    current.edge = { host: edge.host, port: edge.port };
    current.reconciledAt = this.clock();
    this.store.save();
    return this.entry(current, action);
  }

  private fail(token: Token, state: SandboxState | null, error: string): ReconcileEntry {
    const current = this.current(token);
    if (!current) return this.superseded(token);
    const now = this.clock();
    current.failures += 1;
    current.nextAttemptAt = now + backoffDelay(current.failures, this.baseDelayMs, this.maxDelayMs);
    current.lastError = error;
    if (state !== null) current.lastState = state;
    current.edge = null;
    current.reconciledAt = now;
    this.store.save();
    return this.entry(current, "failed", error);
  }

  private current(token: Token): DesiredIdentity | null {
    return this.stale(token) ? null : (this.store.get(token.identityId) ?? null);
  }

  private superseded(token: Token): ReconcileEntry {
    const current = this.store.get(token.identityId);
    if (!current) {
      return { identityId: token.identityId, desired: token.desired, generation: token.generation, action: "superseded", state: null, failures: 0, nextAttemptAt: null };
    }
    return this.entry(current, "superseded");
  }

  private entry(record: DesiredIdentity, action: ReconcileAction, error?: string): ReconcileEntry {
    return {
      identityId: record.identityId,
      desired: record.desired,
      generation: record.generation,
      action,
      state: record.lastState,
      failures: record.failures,
      nextAttemptAt: record.failures > 0 && record.nextAttemptAt > 0 ? record.nextAttemptAt : null,
      ...(error ? { error } : record.lastError && action === "backoff" ? { error: record.lastError } : {}),
    };
  }
}
