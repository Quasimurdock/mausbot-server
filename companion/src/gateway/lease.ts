// GW-603: one lease per identity — who may start the gateway, and from which epoch.
//
// The lease row answers one question for the control plane: which host owns an identity, at which monotonic epoch,
// until when. Acquisition is a compare-and-set inside the store's write transaction, so two hosts racing for the same
// identity produce exactly one winner; a new owner takes epoch + 1, a renewal keeps the epoch, and an old owner that
// finds its epoch superseded must stop its sandbox before it can own anything again.
//
// The lease is control-plane ownership only. A host still accepts a dial from a stale owner until GW-604 adds
// host-side epoch fencing, so cross-host takeover of an expired lease is refused unless `allowCrossHostFailover` is
// enabled. Nothing in this module carries a credential; audit events hold host ids, epochs and fixed reason codes.
import type { StateLease } from "./state-db.ts";

/** The slice of `GatewayStateDb` a lease needs: a read and an atomic read-decide-write. */
export interface LeaseStore {
  getLease(identityId: string): StateLease | undefined;
  updateLease(
    identityId: string,
    decide: (current: StateLease | undefined) => StateLease | null,
  ): StateLease | undefined;
}

export class LeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseError";
  }
}

export interface LeaseObservation {
  readonly identityId: string;
  readonly ownerHost: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly updatedAt: number;
  /** True once `expiresAt <= now` under the injected clock. */
  readonly expired: boolean;
  readonly now: number;
}

export type AcquireDeniedReason = "held_by_other" | "cross_host_failover_disabled" | "step_down_required";

export interface LeaseAcquired {
  readonly ok: true;
  readonly identityId: string;
  readonly hostId: string;
  readonly epoch: number;
  readonly expiresAt: number;
  /** True when the call only renewed a lease this host already held; the epoch did not change. */
  readonly renewed: boolean;
}

export interface LeaseDenied {
  readonly ok: false;
  readonly identityId: string;
  readonly hostId: string;
  readonly reason: AcquireDeniedReason;
  readonly current: LeaseObservation | null;
}

export type AcquireResult = LeaseAcquired | LeaseDenied;

export type RenewLostReason = "no_local_lease" | "missing" | "not_owner" | "epoch_superseded" | "expired";

export interface LeaseRenewed {
  readonly ok: true;
  readonly identityId: string;
  readonly hostId: string;
  readonly epoch: number;
  readonly expiresAt: number;
}

export interface LeaseRenewLost {
  readonly ok: false;
  readonly identityId: string;
  readonly hostId: string;
  readonly reason: RenewLostReason;
  readonly localEpoch: number | null;
  readonly current: LeaseObservation | null;
}

export type RenewResult = LeaseRenewed | LeaseRenewLost;

export interface LeaseReleased {
  readonly ok: true;
  readonly identityId: string;
  readonly hostId: string;
  readonly epoch: number;
  readonly expiresAt: number;
}

export interface LeaseReleaseDenied {
  readonly ok: false;
  readonly identityId: string;
  readonly hostId: string;
  readonly reason: "no_local_lease" | "not_owner";
}

export type ReleaseResult = LeaseReleased | LeaseReleaseDenied;

export type LeaseAuditName =
  | "lease_acquired"
  | "lease_renewed"
  | "lease_denied"
  | "lease_renew_failed"
  | "lease_released"
  | "lease_release_denied"
  | "lease_step_down"
  | "lease_heartbeat"
  | "owner_started"
  | "owner_stopped"
  | "standby_warmed";

/**
 * A structured, secret-free audit record. `detail` holds numbers and fixed codes only — never a credential, a token
 * or free-form peer input.
 */
export interface LeaseAuditEvent {
  readonly event: LeaseAuditName;
  readonly at: number;
  readonly identityId: string;
  readonly hostId: string;
  readonly epoch?: number;
  readonly ownerHost?: string;
  readonly reason?: string;
  readonly detail?: Readonly<Record<string, number | boolean | string>>;
}

export type LeaseAudit = (event: LeaseAuditEvent) => void;

export interface IdentityLeaseManagerOptions {
  readonly store: LeaseStore;
  readonly hostId: string;
  readonly ttlMs: number;
  readonly clock?: () => number;
  /** Extra time after `expiresAt` during which the same owner may still renew. Defaults to 0. */
  readonly graceMs?: number;
  /**
   * Allows a different host to take over an expired lease. Off by default: without GW-604 the old owner can still
   * dial the origin until the host fences by epoch. Enable only on one host, or after GW-604 ships.
   */
  readonly allowCrossHostFailover?: boolean;
  readonly audit?: LeaseAudit;
}

type AcquireDecision =
  | { readonly kind: "denied"; readonly reason: AcquireDeniedReason; readonly current: StateLease | undefined; readonly at: number }
  | { readonly kind: "write"; readonly renewed: boolean; readonly lease: StateLease; readonly at: number };

type RenewDecision =
  | { readonly ok: true; readonly lease: StateLease; readonly at: number }
  | { readonly ok: false; readonly reason: RenewLostReason; readonly current: StateLease | undefined; readonly at: number };

type ReleaseDecision =
  | { readonly ok: true; readonly lease: StateLease; readonly at: number }
  | { readonly ok: false; readonly reason: "not_owner"; readonly current: StateLease | undefined; readonly at: number };

export class IdentityLeaseManager {
  readonly hostId: string;
  readonly ttlMs: number;
  private readonly store: LeaseStore;
  private readonly readClock: () => number;
  private readonly graceMs: number;
  private readonly allowCrossHostFailover: boolean;
  private readonly audit: LeaseAudit | undefined;
  private readonly claims = new Map<string, number>();

  constructor(options: IdentityLeaseManagerOptions) {
    if (typeof options.hostId !== "string" || options.hostId.trim().length === 0) {
      throw new LeaseError("lease: hostId must not be empty");
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new LeaseError("lease: ttlMs must be a positive number");
    }
    const graceMs = options.graceMs ?? 0;
    if (!Number.isFinite(graceMs) || graceMs < 0) {
      throw new LeaseError("lease: graceMs must not be negative");
    }
    this.store = options.store;
    this.hostId = options.hostId;
    this.ttlMs = options.ttlMs;
    this.readClock = options.clock ?? (() => Date.now());
    this.graceMs = graceMs;
    this.allowCrossHostFailover = options.allowCrossHostFailover ?? false;
    this.audit = options.audit;
  }

  /** The injected clock, so a coordinator uses the same time source as the lease. */
  clock(): number {
    return this.readClock();
  }

  /** The epoch this manager last acquired and has not acknowledged losing, if any. */
  localEpoch(identityId: string): number | undefined {
    return this.claims.get(identityId);
  }

  /** Read-only view of the stored lease, including whether it has expired under this clock. */
  observe(identityId: string): LeaseObservation | undefined {
    const lease = this.store.getLease(identityId);
    return lease === undefined ? undefined : this.view(lease, this.readClock());
  }

  current(identityId: string): LeaseObservation | undefined {
    return this.observe(identityId);
  }

  /**
   * True only while the store still agrees this host owns the local claim and the lease has not expired. A local
   * belief alone is never enough.
   */
  isOwner(identityId: string): boolean {
    const claim = this.claims.get(identityId);
    if (claim === undefined) return false;
    const lease = this.store.getLease(identityId);
    if (lease === undefined) return false;
    return lease.ownerHost === this.hostId && lease.epoch === claim && this.readClock() < lease.expiresAt;
  }

  /**
   * True when this manager still carries a local claim the store no longer backs: the owner changed, the stored
   * epoch moved on (or rolled back), or the row disappeared. An owner that recovers from a partition checks this
   * before renewing and stops its sandbox instead.
   */
  shouldStepDown(identityId: string): boolean {
    const claim = this.claims.get(identityId);
    if (claim === undefined) return false;
    const lease = this.store.getLease(identityId);
    if (lease === undefined) return true;
    return lease.ownerHost !== this.hostId || lease.epoch !== claim;
  }

  /**
   * Clears a local claim after the caller stopped its sandbox. Returns false when there was nothing to clear.
   */
  acknowledgeStepDown(identityId: string): boolean {
    const claim = this.claims.get(identityId);
    if (claim === undefined) return false;
    this.claims.delete(identityId);
    const at = this.readClock();
    const current = this.store.getLease(identityId);
    this.emit({
      event: "lease_step_down",
      at,
      identityId,
      hostId: this.hostId,
      epoch: claim,
      ...(current === undefined ? {} : { ownerHost: current.ownerHost, detail: { currentEpoch: current.epoch } }),
    });
    return true;
  }

  /**
   * Tries to become (or stay) the owner. Succeeds when there is no lease, when this host already holds a live lease
   * (a renewal that keeps the epoch), or when the stored lease has expired and takeover is allowed; a takeover always
   * takes epoch + 1. A host with a stale local claim must step down first.
   */
  acquire(identityId: string): AcquireResult {
    const localClaim = this.claims.get(identityId);
    const box: { decision?: AcquireDecision } = {};
    this.store.updateLease(identityId, (current) => {
      const at = this.readClock();
      if (
        localClaim !== undefined &&
        (current === undefined || current.ownerHost !== this.hostId || current.epoch !== localClaim)
      ) {
        box.decision = { kind: "denied", reason: "step_down_required", current, at };
        return null;
      }
      if (current !== undefined && current.ownerHost === this.hostId && at < current.expiresAt) {
        const lease: StateLease = {
          identityId,
          ownerHost: this.hostId,
          epoch: current.epoch,
          expiresAt: at + this.ttlMs,
          updatedAt: at,
        };
        box.decision = { kind: "write", renewed: true, lease, at };
        return lease;
      }
      if (current !== undefined && at < current.expiresAt) {
        box.decision = { kind: "denied", reason: "held_by_other", current, at };
        return null;
      }
      if (current !== undefined && current.ownerHost !== this.hostId && !this.allowCrossHostFailover) {
        box.decision = { kind: "denied", reason: "cross_host_failover_disabled", current, at };
        return null;
      }
      const lease: StateLease = {
        identityId,
        ownerHost: this.hostId,
        epoch: current === undefined ? 1 : current.epoch + 1,
        expiresAt: at + this.ttlMs,
        updatedAt: at,
      };
      box.decision = { kind: "write", renewed: false, lease, at };
      return lease;
    });
    const decision = box.decision;
    if (decision === undefined) throw new LeaseError("lease: acquire decision was not recorded");
    if (decision.kind === "denied") {
      const current = decision.current;
      this.emit({
        event: "lease_denied",
        at: decision.at,
        identityId,
        hostId: this.hostId,
        reason: decision.reason,
        ...(current === undefined ? {} : { epoch: current.epoch, ownerHost: current.ownerHost }),
      });
      return {
        ok: false,
        identityId,
        hostId: this.hostId,
        reason: decision.reason,
        current: current === undefined ? null : this.view(current, decision.at),
      };
    }
    this.claims.set(identityId, decision.lease.epoch);
    this.emit({
      event: decision.renewed ? "lease_renewed" : "lease_acquired",
      at: decision.at,
      identityId,
      hostId: this.hostId,
      epoch: decision.lease.epoch,
      ...(decision.renewed ? { detail: { via: "acquire" } } : {}),
    });
    return {
      ok: true,
      identityId,
      hostId: this.hostId,
      epoch: decision.lease.epoch,
      expiresAt: decision.lease.expiresAt,
      renewed: decision.renewed,
    };
  }

  /**
   * Extends the lease this host holds. Only the owner, at the local epoch, before `expiresAt + graceMs` can renew;
   * a row another host took over is reported as lost and never overwritten.
   */
  renew(identityId: string): RenewResult {
    const claim = this.claims.get(identityId);
    const at = this.readClock();
    if (claim === undefined) {
      const current = this.store.getLease(identityId);
      this.emit({
        event: "lease_renew_failed",
        at,
        identityId,
        hostId: this.hostId,
        reason: "no_local_lease",
        ...(current === undefined ? {} : { ownerHost: current.ownerHost, detail: { currentEpoch: current.epoch } }),
      });
      return {
        ok: false,
        identityId,
        hostId: this.hostId,
        reason: "no_local_lease",
        localEpoch: null,
        current: current === undefined ? null : this.view(current, at),
      };
    }
    const box: { decision?: RenewDecision } = {};
    this.store.updateLease(identityId, (current) => {
      const now = this.readClock();
      if (current === undefined) {
        box.decision = { ok: false, reason: "missing", current, at: now };
        return null;
      }
      if (current.ownerHost !== this.hostId) {
        box.decision = { ok: false, reason: "not_owner", current, at: now };
        return null;
      }
      if (current.epoch !== claim) {
        box.decision = { ok: false, reason: "epoch_superseded", current, at: now };
        return null;
      }
      if (current.expiresAt + this.graceMs <= now) {
        box.decision = { ok: false, reason: "expired", current, at: now };
        return null;
      }
      const lease: StateLease = {
        identityId,
        ownerHost: this.hostId,
        epoch: claim,
        expiresAt: now + this.ttlMs,
        updatedAt: now,
      };
      box.decision = { ok: true, lease, at: now };
      return lease;
    });
    const decision = box.decision;
    if (decision === undefined) throw new LeaseError("lease: renew decision was not recorded");
    if (!decision.ok) {
      const current = decision.current;
      this.emit({
        event: "lease_renew_failed",
        at: decision.at,
        identityId,
        hostId: this.hostId,
        epoch: claim,
        reason: decision.reason,
        ...(current === undefined ? {} : { ownerHost: current.ownerHost, detail: { currentEpoch: current.epoch } }),
      });
      return {
        ok: false,
        identityId,
        hostId: this.hostId,
        reason: decision.reason,
        localEpoch: claim,
        current: current === undefined ? null : this.view(current, decision.at),
      };
    }
    this.emit({
      event: "lease_renewed",
      at: decision.at,
      identityId,
      hostId: this.hostId,
      epoch: decision.lease.epoch,
      detail: { via: "renew" },
    });
    return {
      ok: true,
      identityId,
      hostId: this.hostId,
      epoch: decision.lease.epoch,
      expiresAt: decision.lease.expiresAt,
    };
  }

  /**
   * Gives up ownership now by marking the row expired; the epoch stays in place so the next taker must use epoch + 1.
   */
  release(identityId: string): ReleaseResult {
    const claim = this.claims.get(identityId);
    const at = this.readClock();
    if (claim === undefined) {
      this.emit({
        event: "lease_release_denied",
        at,
        identityId,
        hostId: this.hostId,
        reason: "no_local_lease",
      });
      return { ok: false, identityId, hostId: this.hostId, reason: "no_local_lease" };
    }
    const box: { decision?: ReleaseDecision } = {};
    this.store.updateLease(identityId, (current) => {
      const now = this.readClock();
      if (current === undefined || current.ownerHost !== this.hostId || current.epoch !== claim) {
        box.decision = { ok: false, reason: "not_owner", current, at: now };
        return null;
      }
      const lease: StateLease = {
        identityId,
        ownerHost: this.hostId,
        epoch: claim,
        expiresAt: Math.min(current.expiresAt, now),
        updatedAt: now,
      };
      box.decision = { ok: true, lease, at: now };
      return lease;
    });
    const decision = box.decision;
    if (decision === undefined) throw new LeaseError("lease: release decision was not recorded");
    if (!decision.ok) {
      const current = decision.current;
      this.emit({
        event: "lease_release_denied",
        at: decision.at,
        identityId,
        hostId: this.hostId,
        epoch: claim,
        reason: decision.reason,
        ...(current === undefined ? {} : { ownerHost: current.ownerHost, detail: { currentEpoch: current.epoch } }),
      });
      return { ok: false, identityId, hostId: this.hostId, reason: "not_owner" };
    }
    this.claims.delete(identityId);
    this.emit({
      event: "lease_released",
      at: decision.at,
      identityId,
      hostId: this.hostId,
      epoch: claim,
    });
    return { ok: true, identityId, hostId: this.hostId, epoch: claim, expiresAt: decision.lease.expiresAt };
  }

  private view(lease: StateLease, at: number): LeaseObservation {
    return {
      identityId: lease.identityId,
      ownerHost: lease.ownerHost,
      epoch: lease.epoch,
      expiresAt: lease.expiresAt,
      updatedAt: lease.updatedAt,
      expired: at >= lease.expiresAt,
      now: at,
    };
  }

  private emit(event: LeaseAuditEvent): void {
    this.audit?.(event);
  }
}

export interface OwnerActions {
  /** Prepare an empty sandbox or pull the image. Must not inject credentials or dial the origin. */
  warm?(identityId: string): void | Promise<void>;
  /** Hand the gateway its credentials and let it dial. Called only for the epoch that holds the lease. */
  start(identityId: string, epoch: number): void | Promise<void>;
  /** Stop this host's sandbox for the identity. Called once per owned epoch when the lease is lost or released. */
  stop(identityId: string, epoch: number): void | Promise<void>;
}

export interface LeaseGatedOwnerOptions {
  readonly leases: IdentityLeaseManager;
  readonly identityId: string;
  readonly actions: OwnerActions;
  readonly audit?: LeaseAudit;
}

export type LeaseGatedRole = "owner" | "standby" | "stepped-down";

export interface HeartbeatResult {
  readonly identityId: string;
  readonly hostId: string;
  readonly role: LeaseGatedRole;
  readonly epoch: number | null;
  readonly action: "started" | "renewed" | "stopped" | "warmed" | "none";
  readonly reason?: string;
  readonly at: number;
}

/**
 * The smallest orchestration that turns a lease into "only the owner starts the gateway". A heartbeat renews when
 * this host owns, acquires when the lease is free, warms only while standing by, and stops the sandbox the moment
 * the local epoch no longer matches the store.
 */
export class LeaseGatedOwner {
  private readonly leases: IdentityLeaseManager;
  private readonly identityId: string;
  private readonly actions: OwnerActions;
  private readonly audit: LeaseAudit | undefined;
  private started = false;
  private warmed = false;

  constructor(options: LeaseGatedOwnerOptions) {
    this.leases = options.leases;
    this.identityId = options.identityId;
    this.actions = options.actions;
    this.audit = options.audit;
  }

  async heartbeat(): Promise<HeartbeatResult> {
    const identityId = this.identityId;
    const at = this.leases.clock();
    if (this.leases.shouldStepDown(identityId)) {
      return this.standDown("epoch_superseded", at);
    }
    if (this.leases.localEpoch(identityId) !== undefined) {
      const renewed = this.leases.renew(identityId);
      if (!renewed.ok) return this.standDown(renewed.reason, at);
      if (!this.started) {
        await this.actions.start(identityId, renewed.epoch);
        this.started = true;
        this.warmed = false;
        this.emit({ event: "owner_started", at, identityId, hostId: this.leases.hostId, epoch: renewed.epoch });
        return { identityId, hostId: this.leases.hostId, role: "owner", epoch: renewed.epoch, action: "started", at };
      }
      this.emit({ event: "lease_heartbeat", at, identityId, hostId: this.leases.hostId, epoch: renewed.epoch });
      return { identityId, hostId: this.leases.hostId, role: "owner", epoch: renewed.epoch, action: "renewed", at };
    }
    const acquired = this.leases.acquire(identityId);
    if (acquired.ok) {
      await this.actions.start(identityId, acquired.epoch);
      this.started = true;
      this.warmed = false;
      this.emit({ event: "owner_started", at, identityId, hostId: this.leases.hostId, epoch: acquired.epoch });
      return { identityId, hostId: this.leases.hostId, role: "owner", epoch: acquired.epoch, action: "started", at };
    }
    let action: HeartbeatResult["action"] = "none";
    if (!this.warmed && this.actions.warm !== undefined) {
      await this.actions.warm(identityId);
      this.warmed = true;
      action = "warmed";
      this.emit({
        event: "standby_warmed",
        at,
        identityId,
        hostId: this.leases.hostId,
        reason: acquired.reason,
        ...(acquired.current === null ? {} : { epoch: acquired.current.epoch, ownerHost: acquired.current.ownerHost }),
      });
    }
    return {
      identityId,
      hostId: this.leases.hostId,
      role: "standby",
      epoch: acquired.current?.epoch ?? null,
      action,
      reason: acquired.reason,
      at,
    };
  }

  /** Graceful stop: stop the sandbox, then release the lease so another owner can take epoch + 1 right away. */
  async shutdown(): Promise<void> {
    const identityId = this.identityId;
    const at = this.leases.clock();
    const epoch = this.leases.localEpoch(identityId) ?? null;
    if (this.started) {
      await this.actions.stop(identityId, epoch ?? 0);
      this.started = false;
      this.emit({
        event: "owner_stopped",
        at,
        identityId,
        hostId: this.leases.hostId,
        ...(epoch === null ? {} : { epoch }),
        reason: "released",
      });
    }
    if (epoch !== null) {
      this.leases.release(identityId);
      this.leases.acknowledgeStepDown(identityId);
    }
    this.warmed = false;
  }

  private async standDown(reason: string, at: number): Promise<HeartbeatResult> {
    const identityId = this.identityId;
    const epoch = this.leases.localEpoch(identityId) ?? null;
    let stopped = false;
    if (this.started) {
      await this.actions.stop(identityId, epoch ?? 0);
      this.started = false;
      stopped = true;
      this.emit({
        event: "owner_stopped",
        at,
        identityId,
        hostId: this.leases.hostId,
        ...(epoch === null ? {} : { epoch }),
        reason,
      });
    }
    this.leases.acknowledgeStepDown(identityId);
    this.warmed = false;
    return {
      identityId,
      hostId: this.leases.hostId,
      role: "stepped-down",
      epoch,
      action: stopped ? "stopped" : "none",
      reason,
      at,
    };
  }

  private emit(event: LeaseAuditEvent): void {
    this.audit?.(event);
  }
}