// GW-606 lifecycle audit: provisioning, revoke, rotation, lease acquire, start and stop, written through the
// GW-601 state database's `audit` table. A row's subject is the short irreversible label (status.ts#shortLabel),
// never the raw identity or device id, and its detail is fixed codes, numbers and host ids only — no secret.
import type { LeaseAudit, LeaseAuditEvent } from "./lease.ts";
import type { DeviceAuditEvent, DeviceAuditSink } from "./provision.ts";
import type { ReconcileEntry } from "./reconcile.ts";
import type { GatewayMetrics } from "./observability.ts";
import { shortLabel } from "./status.ts";

/** The slice of `GatewayStateDb` the auditor needs; structural so tests can pass anything with appendAudit. */
export interface AuditStore {
  appendAudit(
    event: string,
    detail?: Record<string, unknown>,
    identityId?: string | null,
    at?: number,
  ): number;
}

export const LIFECYCLE_AUDIT = {
  provisioned: "gateway.device.provisioned",
  revoked: "gateway.device.revoked",
  rotated: "gateway.device.rotated",
  started: "gateway.started",
  stopped: "gateway.stopped",
  removed: "gateway.removed",
} as const;

export interface LifecycleAuditorOptions {
  readonly store: AuditStore;
  readonly clock?: () => number;
}

export class LifecycleAuditor {
  readonly #store: AuditStore;
  readonly #clock: () => number;

  constructor(options: LifecycleAuditorOptions) {
    this.#store = options.store;
    this.#clock = options.clock ?? (() => Date.now());
  }

  /** Writes one row keyed by the subject's short label. The raw subject id never reaches the audit table. */
  record(
    event: string,
    subjectId: string,
    detail: Record<string, unknown> = {},
    at = this.#clock(),
  ): number {
    const label = shortLabel(subjectId);
    return this.#store.appendAudit(event, { ...detail, label }, label, at);
  }

  provisioned(deviceId: string, at = this.#clock()): number {
    return this.record(LIFECYCLE_AUDIT.provisioned, deviceId, {}, at);
  }

  revoked(deviceId: string, at = this.#clock()): number {
    return this.record(LIFECYCLE_AUDIT.revoked, deviceId, {}, at);
  }

  rotated(deviceId: string, at = this.#clock()): number {
    return this.record(LIFECYCLE_AUDIT.rotated, deviceId, {}, at);
  }

  started(identityId: string, detail: Record<string, unknown> = {}, at = this.#clock()): number {
    return this.record(LIFECYCLE_AUDIT.started, identityId, detail, at);
  }

  stopped(identityId: string, detail: Record<string, unknown> = {}, at = this.#clock()): number {
    return this.record(LIFECYCLE_AUDIT.stopped, identityId, detail, at);
  }

  /** Writes one row for a lease event, keeping only the fixed fields the lease manager emits. */
  lease(event: LeaseAuditEvent): number {
    const detail: Record<string, unknown> = { hostId: event.hostId };
    if (event.epoch !== undefined) detail.epoch = event.epoch;
    if (event.ownerHost !== undefined) detail.ownerHost = event.ownerHost;
    if (event.reason !== undefined) detail.reason = event.reason;
    if (event.detail !== undefined) Object.assign(detail, event.detail);
    return this.record(event.event, event.identityId, detail, event.at);
  }

  /** Writes one row for a provisioning, revoke or rotation event from the device CLI. */
  device(event: DeviceAuditEvent): number {
    return this.record(event.event, event.deviceId, {}, event.at);
  }

  /** Maps a reconcile pass to a lifecycle row; returns null when the pass changed no lifecycle state. */
  reconcile(entry: ReconcileEntry, at = this.#clock()): number | null {
    if (entry.action === "created" || entry.action === "started" || entry.action === "recreated") {
      return this.started(
        entry.identityId,
        {
          action: entry.action,
          state: entry.state,
          generation: entry.generation,
          failures: entry.failures,
        },
        at,
      );
    }
    if (entry.action === "stopped") {
      return this.stopped(
        entry.identityId,
        { action: entry.action, state: entry.state, generation: entry.generation },
        at,
      );
    }
    if (entry.action === "removed") {
      return this.record(LIFECYCLE_AUDIT.removed, entry.identityId, { action: entry.action }, at);
    }
    return null;
  }
}

/** `DeviceAuditSink` that writes provisioning, revoke and rotation rows through the audit table. */
export function deviceAuditSink(auditor: LifecycleAuditor): DeviceAuditSink {
  return (event) => {
    auditor.device(event);
  };
}

export interface LeaseAuditBridgeOptions {
  readonly auditor?: LifecycleAuditor;
  readonly metrics?: GatewayMetrics;
}

/**
 * `LeaseAudit` sink combining the audit table and the lease-switch counter. A switch is an acquisition whose
 * owner host differs from the previous acquisition for that identity; a renewal keeps the owner and does not count.
 */
export function leaseAuditBridge(options: LeaseAuditBridgeOptions): LeaseAudit {
  const owners = new Map<string, string>();
  return (event) => {
    options.auditor?.lease(event);
    if (event.event !== "lease_acquired") return;
    const previous = owners.get(event.identityId);
    if (previous !== undefined && previous !== event.hostId) options.metrics?.recordLeaseSwitch(event.identityId);
    owners.set(event.identityId, event.hostId);
  };
}
