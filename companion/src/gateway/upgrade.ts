// GW-703: supply-chain pinning and rolling upgrade/rollback for the web-gateway image.
//
// `deploy/gateway/versions.json` is the lock: it names the gateway image by digest, the previous good digest for
// rollback, and the verified `msb` and `node-datachannel` versions. A rollout rebuilds the canary identity first and
// the rest one at a time through the reconciler's per-identity lock, gates every new sandbox on health, reverts a
// failing identity to the image it ran before, and opens a circuit breaker after N consecutive failures on the same
// image so a bad build is held instead of restarted forever. A revoked identity is never resurrected by a rollout.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DATA_DIR, writeFileAtomic } from "../state.ts";
import {
  backoffDelay,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  type DesiredStateBackend,
  type Reconciler,
  type ReconcileEntry,
} from "./reconcile.ts";
import { sandboxName, type SandboxProvider, type SandboxSpec } from "./sandbox.ts";

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

export class VersionLockError extends Error {
  readonly file: string;

  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.name = "VersionLockError";
    this.file = file;
  }
}

export interface GatewayImagePin {
  readonly repository: string;
  readonly digest: string;
  readonly previousGoodDigest: string;
}

/** The supply-chain lock read from `deploy/gateway/versions.json`. */
export interface VersionLock {
  readonly schemaVersion: 1;
  readonly msbVersion: string;
  readonly nodeDatachannelVersion: string;
  readonly gateway: GatewayImagePin;
}

function versionsFile(): string {
  const configured = process.env.OMB_GATEWAY_VERSIONS_FILE;
  if (configured) return configured;
  const candidates = [
    fileURLToPath(new URL("../../../deploy/gateway/versions.json", import.meta.url)),
    fileURLToPath(new URL("../../deploy/gateway/versions.json", import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export const DEFAULT_VERSIONS_FILE = versionsFile();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function requireString(value: unknown, field: string, file: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new VersionLockError(file, `${field} must be a non-empty string`);
  }
  return value;
}

function requireVersion(value: unknown, field: string, file: string): string {
  if (typeof value !== "string" || !VERSION_PATTERN.test(value)) {
    throw new VersionLockError(file, `${field} must be a pinned semantic version`);
  }
  return value;
}

function requireDigest(value: unknown, field: string, file: string): string {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) {
    throw new VersionLockError(file, `${field} must be a sha256:<64 lowercase hex> digest`);
  }
  return value;
}

export function parseVersionLock(raw: unknown, file = "versions.json"): VersionLock {
  if (!isRecord(raw)) throw new VersionLockError(file, "must be a JSON object");
  if (raw.schemaVersion !== 1) throw new VersionLockError(file, "schemaVersion must be 1");
  const gateway = raw.gateway;
  if (!isRecord(gateway)) throw new VersionLockError(file, "gateway must be an object");
  const repository = requireString(gateway.repository, "gateway.repository", file);
  if (repository.includes("@") || /\s/.test(repository)) {
    throw new VersionLockError(file, "gateway.repository must not contain a digest or whitespace");
  }
  return {
    schemaVersion: 1,
    msbVersion: requireVersion(raw.msbVersion, "msbVersion", file),
    nodeDatachannelVersion: requireVersion(raw.nodeDatachannelVersion, "nodeDatachannelVersion", file),
    gateway: {
      repository,
      digest: requireDigest(gateway.digest, "gateway.digest", file),
      previousGoodDigest: requireDigest(gateway.previousGoodDigest, "gateway.previousGoodDigest", file),
    },
  };
}

export function loadVersionLock(file = DEFAULT_VERSIONS_FILE): VersionLock {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new VersionLockError(file, `could not be read: ${reason(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VersionLockError(file, "is not valid JSON");
  }
  return parseVersionLock(parsed, file);
}

/** A gateway image reference is pinned when it ends in `@sha256:<64 lowercase hex>`. A mutable tag alone is refused. */
export function isPinnedImage(image: string): boolean {
  return /@sha256:[0-9a-f]{64}$/.test(image);
}

export function assertPinnedImage(image: string): string {
  if (!isPinnedImage(image)) {
    throw new Error("gateway image must be pinned by digest (repository@sha256:<64 lowercase hex>), not a mutable tag");
  }
  return image;
}

export function pinnedImage(repository: string, digest: string): string {
  if (repository.length === 0 || repository.includes("@") || /\s/.test(repository)) {
    throw new Error("gateway repository must be a non-empty reference without a digest");
  }
  if (!DIGEST_PATTERN.test(digest)) {
    throw new Error("gateway digest must be sha256:<64 lowercase hex>");
  }
  return `${repository}@${digest}`;
}

export function gatewayImage(pin: GatewayImagePin, digest = pin.digest): string {
  return pinnedImage(pin.repository, digest);
}

export interface DigestFailureState {
  failures: number;
  nextAttemptAt: number;
  held: boolean;
  lastError?: string;
  updatedAt: number;
}

export interface UpgradeState {
  version: 1;
  currentImage: string | null;
  previousGoodImage: string | null;
  digests: Record<string, DigestFailureState>;
}

export class UpgradeStateError extends Error {
  readonly file: string;

  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.name = "UpgradeStateError";
    this.file = file;
  }
}

function emptyUpgradeState(): UpgradeState {
  return { version: 1, currentImage: null, previousGoodImage: null, digests: {} };
}

function nullableString(value: unknown, field: string, file: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new UpgradeStateError(file, `${field} must be a string or null`);
}

function parseUpgradeState(raw: unknown, file: string): UpgradeState {
  if (!isRecord(raw) || raw.version !== 1) throw new UpgradeStateError(file, "is not a version 1 upgrade-state file");
  const currentImage = nullableString(raw.currentImage, "currentImage", file);
  const previousGoodImage = nullableString(raw.previousGoodImage, "previousGoodImage", file);
  if (!isRecord(raw.digests)) throw new UpgradeStateError(file, "digests must be an object");
  const digests: Record<string, DigestFailureState> = {};
  for (const [image, value] of Object.entries(raw.digests)) {
    if (!isRecord(value)) throw new UpgradeStateError(file, "a digest row must be an object");
    if (typeof value.failures !== "number" || !Number.isInteger(value.failures) || value.failures < 0) {
      throw new UpgradeStateError(file, "digest failures must be a non-negative integer");
    }
    if (typeof value.nextAttemptAt !== "number" || !Number.isFinite(value.nextAttemptAt) || value.nextAttemptAt < 0) {
      throw new UpgradeStateError(file, "digest nextAttemptAt must be a non-negative number");
    }
    if (typeof value.held !== "boolean") throw new UpgradeStateError(file, "digest held must be a boolean");
    if (value.updatedAt !== undefined && (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt))) {
      throw new UpgradeStateError(file, "digest updatedAt must be a number");
    }
    if (value.lastError !== undefined && typeof value.lastError !== "string") {
      throw new UpgradeStateError(file, "digest lastError must be a string");
    }
    digests[image] = {
      failures: value.failures,
      nextAttemptAt: value.nextAttemptAt,
      held: value.held,
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
      ...(typeof value.lastError === "string" ? { lastError: value.lastError } : {}),
    };
  }
  return { version: 1, currentImage, previousGoodImage, digests };
}

export interface RollingUpgradeOptions {
  readonly reconciler: Reconciler;
  readonly provider: SandboxProvider;
  readonly store: DesiredStateBackend;
  readonly clock?: () => number;
  readonly stateFile?: string;
  readonly maxConsecutiveFailures?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Post-start readiness gate; defaults to `inspect()` reporting running with a published edge port. */
  readonly health?: (identityId: string, spec: SandboxSpec) => boolean | Promise<boolean>;
  readonly log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface RolloutRequest {
  readonly image: string;
  /** In rollout order: the first eligible identity is the canary, then the rest one by one. */
  readonly identities: readonly string[];
}

export type RolloutStatus = "promoted" | "aborted" | "held" | "backoff" | "empty";

export interface RolloutResult {
  readonly status: RolloutStatus;
  readonly image: string;
  readonly upgraded: readonly string[];
  readonly rolledBack: readonly string[];
  readonly skipped: readonly string[];
  readonly failures: number;
  readonly nextAttemptAt: number | null;
  readonly error?: string;
}

export class RollingUpgrade {
  readonly stateFile: string;
  private readonly reconciler: Reconciler;
  private readonly provider: SandboxProvider;
  private readonly store: DesiredStateBackend;
  private readonly clock: () => number;
  private readonly maxConsecutiveFailures: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly health: ((identityId: string, spec: SandboxSpec) => boolean | Promise<boolean>) | null;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;
  private readonly state: UpgradeState;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RollingUpgradeOptions) {
    this.reconciler = options.reconciler;
    this.provider = options.provider;
    this.store = options.store;
    this.clock = options.clock ?? (() => Date.now());
    this.stateFile = options.stateFile ?? join(DATA_DIR, "gateway-upgrade.json");
    const maxFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    if (!Number.isInteger(maxFailures) || maxFailures < 1) {
      throw new Error("maxConsecutiveFailures must be a positive integer");
    }
    this.maxConsecutiveFailures = maxFailures;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.health = options.health ?? null;
    this.log = options.log ?? (() => {});
    this.state = this.loadState();
  }

  get currentImage(): string | null {
    return this.state.currentImage;
  }

  get previousGoodImage(): string | null {
    return this.state.previousGoodImage;
  }

  snapshot(): UpgradeState {
    return structuredClone(this.state);
  }

  digestState(image: string): DigestFailureState | null {
    const found = this.state.digests[image];
    return found ? { ...found } : null;
  }

  isHeld(image: string): boolean {
    return this.state.digests[image]?.held === true;
  }

  /** Clears breaker/backoff state for one image, or every image when called without arguments. */
  reset(image?: string): void {
    if (image === undefined) this.state.digests = {};
    else delete this.state.digests[image];
    this.saveState();
  }

  rollout(request: RolloutRequest): Promise<RolloutResult> {
    const run = this.queue.then(() => this.rolloutNow(request));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async rolloutNow(request: RolloutRequest): Promise<RolloutResult> {
    const image = assertPinnedImage(request.image);
    const now = this.clock();
    const known = this.state.digests[image];
    if (known?.held) {
      return {
        status: "held",
        image,
        upgraded: [],
        rolledBack: [],
        skipped: [],
        failures: known.failures,
        nextAttemptAt: known.nextAttemptAt,
        ...(known.lastError ? { error: known.lastError } : {}),
      };
    }
    if (known && known.failures > 0 && known.nextAttemptAt > now) {
      return {
        status: "backoff",
        image,
        upgraded: [],
        rolledBack: [],
        skipped: [],
        failures: known.failures,
        nextAttemptAt: known.nextAttemptAt,
        ...(known.lastError ? { error: known.lastError } : {}),
      };
    }

    const skipped: string[] = [];
    const targets: { identityId: string; previous: SandboxSpec }[] = [];
    const seen = new Set<string>();
    for (const identityId of request.identities) {
      if (seen.has(identityId)) continue;
      seen.add(identityId);
      const record = this.store.get(identityId);
      if (!record || record.desired !== "running" || !record.spec) {
        skipped.push(identityId);
        continue;
      }
      targets.push({ identityId, previous: record.spec });
    }
    if (targets.length === 0) {
      return { status: "empty", image, upgraded: [], rolledBack: [], skipped, failures: 0, nextAttemptAt: null };
    }

    const priorImage = this.state.currentImage ?? targets[0].previous.image;
    const upgraded: string[] = [];
    for (const target of targets) {
      const record = this.store.get(target.identityId);
      if (!record || record.desired !== "running" || !record.spec) {
        skipped.push(target.identityId);
        continue;
      }
      const previous = record.spec;
      if (previous.image === image) {
        upgraded.push(target.identityId);
        continue;
      }
      const nextSpec: SandboxSpec = { ...previous, image };
      let error: string | null = null;
      try {
        const entry = await this.reconciler.replaceSandbox(target.identityId, nextSpec);
        if (entry.desired !== "running") {
          skipped.push(target.identityId);
          continue;
        }
        if (entry.state !== "running") {
          error = entry.error ?? `sandbox is ${entry.state ?? "unknown"} after upgrade`;
        } else if (!(await this.healthy(target.identityId, nextSpec))) {
          error = "post-start health gate failed";
        }
      } catch (caught) {
        error = reason(caught);
      }
      if (error === null) {
        upgraded.push(target.identityId);
        continue;
      }

      const rolledBack = await this.rollback(target.identityId, previous);
      const failure = this.recordFailure(image, error, this.clock());
      const detail = rolledBack ? error : `${error}; rollback to previous image failed`;
      this.log(failure.held ? "upgrade_held" : "upgrade_aborted", {
        image,
        identity: target.identityId,
        failures: failure.failures,
        rolledBack,
        error: detail,
      });
      return {
        status: failure.held ? "held" : "aborted",
        image,
        upgraded,
        rolledBack: rolledBack ? [target.identityId] : [],
        skipped,
        failures: failure.failures,
        nextAttemptAt: failure.nextAttemptAt,
        error: detail,
      };
    }

    this.recordSuccess(image, priorImage);
    this.log("upgrade_promoted", { image, upgraded, skipped });
    return { status: "promoted", image, upgraded, rolledBack: [], skipped, failures: 0, nextAttemptAt: null };
  }

  private async healthy(identityId: string, spec: SandboxSpec): Promise<boolean> {
    const gate = this.health;
    if (gate) return await gate(identityId, spec);
    const info = await this.provider.inspect(sandboxName(identityId));
    return info.state === "running" && info.edge !== null;
  }

  private async rollback(identityId: string, previous: SandboxSpec): Promise<boolean> {
    const record = this.store.get(identityId);
    if (!record || record.desired !== "running") return false;
    try {
      const entry: ReconcileEntry = await this.reconciler.replaceSandbox(identityId, previous);
      if (entry.desired !== "running" || entry.state !== "running") return false;
      return await this.healthy(identityId, previous);
    } catch {
      return false;
    }
  }

  private recordFailure(image: string, error: string, now: number): DigestFailureState {
    const failures = (this.state.digests[image]?.failures ?? 0) + 1;
    const next: DigestFailureState = {
      failures,
      nextAttemptAt: now + backoffDelay(failures, this.baseDelayMs, this.maxDelayMs),
      held: failures >= this.maxConsecutiveFailures,
      lastError: error.slice(0, 200),
      updatedAt: now,
    };
    this.state.digests[image] = next;
    this.saveState();
    return next;
  }

  private recordSuccess(image: string, priorImage: string): void {
    const previous = this.state.currentImage;
    const previousGood =
      previous !== null && previous !== image
        ? previous
        : priorImage !== image
          ? priorImage
          : this.state.previousGoodImage;
    this.state.currentImage = image;
    this.state.previousGoodImage = previousGood;
    delete this.state.digests[image];
    this.saveState();
  }

  private loadState(): UpgradeState {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyUpgradeState();
      throw new UpgradeStateError(this.stateFile, `could not be read: ${reason(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UpgradeStateError(this.stateFile, "is not valid JSON; refusing to start from an empty upgrade state");
    }
    return parseUpgradeState(parsed, this.stateFile);
  }

  private saveState(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.stateFile, JSON.stringify(this.state, null, 2));
  }
}
