// GW-403: the one seam between the controller and "a micro VM that holds one identity's gateway".
//
// Nothing above this file may import a sandbox SDK or run `msb`: the controller reconciles through this interface,
// tests drive the in-memory Fake, and only `microsandbox.ts` knows that microsandbox exists. That is what keeps the
// orchestration testable on a machine without a hypervisor, and what lets an alternative runtime (OpenSandbox,
// gVisor/Kata) be added later without touching reconcile.
import { createHash } from "node:crypto";

import { limitsForSpec, SandboxLimitError, type SandboxLimits } from "./limits.ts";

/**
 * `starting` is the window between "created" and "answering on its edge port"; a VM that crashed or refused to boot
 * is `failed` and stays there until something removes it. `missing` is the only state no provider call can produce.
 */
export type SandboxState = "missing" | "stopped" | "starting" | "running" | "failed";

/** Where the gateway's edge port answers on this host. Loopback in the MVP: the outer reverse proxy is local. */
export interface SandboxEndpoint {
  readonly host: string;
  readonly port: number;
}

/** Everything a provider needs to make one identity's sandbox. Deliberately contains no secret: the enrollment
 * bundle is injected by GW-402 after the sandbox exists, not baked into the spec. */
export interface SandboxSpec {
  readonly identityId: string;
  /** OCI reference, pinned by digest in production. */
  readonly image: string;
  /** The only address the VM may reach: the host's E2E endpoint. */
  readonly egress: { readonly host: string; readonly port: number };
  /** The guest port the edge proxy connects to; also published on the host's loopback. */
  readonly edgePort: number;
  /** Declarative per-sandbox limits (GW-702); providers resolve omitted fields with limitsForSpec(). */
  readonly limits?: SandboxLimits;
  /** Pre-GW-702 single-field overrides; kept so specs written before limits existed still validate. */
  readonly cpus?: number;
  readonly memoryMb?: number;
}

/** What a sandbox is consuming right now, in the units its limits are declared in. */
export interface SandboxUsage {
  readonly connections: number;
  readonly bandwidthKbps: number;
  readonly cpus: number;
  readonly memoryMb: number;
  readonly diskMb: number;
}

export interface SandboxHealth {
  readonly name: string;
  readonly state: SandboxState;
  /** The gateway process is alive; one sandbox's saturation must never turn another sandbox unhealthy. */
  readonly ok: boolean;
  /** Every declared limit of this sandbox is fully consumed. */
  readonly saturated: boolean;
}

export interface SandboxInfo {
  readonly name: string;
  readonly state: SandboxState;
  /** Null unless the sandbox is running and the port mapping was read back. */
  readonly edge: SandboxEndpoint | null;
  /** A stable, secret-free reason for a non-running state. Shown in the operator log only. */
  readonly detail?: string;
}

export interface SandboxProvider {
  /**
   * Idempotent. A second call for the same identity must not produce a second sandbox: it adopts the running one,
   * starts a stopped one, and only creates when nothing is there.
   */
  ensure(spec: SandboxSpec): Promise<SandboxInfo>;
  start(name: string): Promise<SandboxInfo>;
  stop(name: string): Promise<void>;
  /** Removes the sandbox and its disk. Called when an identity is revoked; never from a page. */
  remove(name: string): Promise<void>;
  inspect(name: string): Promise<SandboxInfo>;
}

/**
 * A deterministic name per identity, so a controller restart can find what it already made (GW-404's "adopt or clean
 * up" requirement) and so two replicas cannot both create one. The hash keeps arbitrary identity ids out of a name
 * that ends up in `msb` argv and in process listings.
 */
export function sandboxName(identityId: string): string {
  const digest = createHash("sha256").update(identityId).digest("hex");
  return `omb-gw-${digest.slice(0, 12)}`;
}

/** The label every sandbox of ours carries, so reconcile can list its own and nothing else. */
export const IDENTITY_LABEL = "omb-identity";

/**
 * The egress rules for one sandbox, in microsandbox's rule grammar:
 * `<action>[:<direction>]@<target>[:<proto>[:<ports>]]`.
 *
 * Deny by default, then allow exactly the host's E2E endpoint. No `allow@private`, no CIDR that covers the host's
 * LAN: threat 4 of the ADR is only true if this list stays this short. `dns` is allowed because the target may be a
 * name rather than a literal, and name resolution is how it is reached.
 */
export function egressRules(spec: SandboxSpec): string[] {
  const host = spec.egress.host;
  const port = spec.egress.port;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("sandbox: egress target must be host:port");
  }
  // A bare name needs DNS; a literal address must not be given a resolver it does not need.
  const literal = /^[0-9.]+$/.test(host) || host.includes(":");
  const rules = [`allow@${host}:tcp:${port}`];
  if (!literal) rules.unshift("allow@dns");
  return rules;
}

export interface FakeSandboxOptions {
  /** Simulated create latency, in ms. 0 resolves on the next tick. */
  readonly createDelayMs?: number;
  /** Fail every create with this reason until `clearFailures()`. */
  failCreate?: string;
  /** Fail every start with this reason until `clearFailures()`. */
  failStart?: string;
  /** Create a sandbox that boots but never publishes its port. */
  readonly omitEdgePort?: boolean;
  /** Called on every await, so a test can advance a fake clock instead of sleeping. */
  readonly delay?: (ms: number) => Promise<void>;
}

/**
 * An in-memory provider with the failure modes the controller has to survive: a slow create, a create that always
 * fails, a start that refuses, a VM that boots without a reachable port, and a crash (`crash()`). Nothing here waits
 * on real time unless a test asks it to.
 */
interface FakeSandboxEntry {
  spec: SandboxSpec;
  state: SandboxState;
  detail?: string;
  limits: SandboxLimits;
  usage: MutableSandboxUsage;
}

type MutableSandboxUsage = { -readonly [K in keyof SandboxUsage]: SandboxUsage[K] };

const emptyUsage = (): MutableSandboxUsage => ({
  connections: 0,
  bandwidthKbps: 0,
  cpus: 0,
  memoryMb: 0,
  diskMb: 0,
});

export class FakeSandboxProvider implements SandboxProvider {
  readonly calls: { op: string; name: string }[] = [];
  private readonly options: FakeSandboxOptions;
  private readonly sandboxes = new Map<string, FakeSandboxEntry>();

  constructor(options: FakeSandboxOptions = {}) {
    this.options = options;
  }

  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    const name = sandboxName(spec.identityId);
    this.calls.push({ op: "ensure", name });
    const limits = limitsForSpec(spec);
    const existing = this.sandboxes.get(name);
    if (existing?.state === "running" || existing?.state === "starting") return this.info(name);
    if (existing?.state === "stopped") return this.start(name);
    if (this.options.failCreate) {
      this.sandboxes.set(name, { spec, state: "failed", detail: this.options.failCreate, limits, usage: emptyUsage() });
      return this.info(name);
    }
    if (this.options.createDelayMs) await (this.options.delay ?? sleep)(this.options.createDelayMs);
    this.sandboxes.set(name, { spec, state: "running", limits, usage: emptyUsage() });
    return this.info(name);
  }

  async start(name: string): Promise<SandboxInfo> {
    this.calls.push({ op: "start", name });
    const entry = this.sandboxes.get(name);
    if (!entry) return { name, state: "missing", edge: null, detail: "not found" };
    if (this.options.failStart) {
      entry.state = "failed";
      entry.detail = this.options.failStart;
      return this.info(name);
    }
    entry.state = "running";
    entry.detail = undefined;
    entry.usage = emptyUsage();
    return this.info(name);
  }

  async stop(name: string): Promise<void> {
    this.calls.push({ op: "stop", name });
    const entry = this.sandboxes.get(name);
    if (entry && entry.state !== "missing") entry.state = "stopped";
  }

  async remove(name: string): Promise<void> {
    this.calls.push({ op: "remove", name });
    this.sandboxes.delete(name);
  }

  async inspect(name: string): Promise<SandboxInfo> {
    this.calls.push({ op: "inspect", name });
    return this.info(name);
  }

  /** Simulates a VM that died on its own: the process is gone, the disk is still there. */
  crash(name: string, detail = "exited unexpectedly"): void {
    const entry = this.sandboxes.get(name);
    if (entry) {
      entry.state = "stopped";
      entry.detail = detail;
    }
  }

  /** Simulates a sandbox that boots but whose port never answers, e.g. a gateway that exits on a bad bundle. */
  markFailed(name: string, detail: string): void {
    const entry = this.sandboxes.get(name);
    if (entry) {
      entry.state = "failed";
      entry.detail = detail;
    }
  }

  /** Stops injecting create/start failures, so a test can prove the retry after a backoff then succeeds. */
  clearFailures(): void {
    delete this.options.failCreate;
    delete this.options.failStart;
  }

  names(): string[] {
    return [...this.sandboxes.keys()].sort();
  }

  limitsOf(name: string): SandboxLimits | null {
    return this.sandboxes.get(name)?.limits ?? null;
  }

  usage(name: string): SandboxUsage {
    return { ...this.running(name).usage };
  }

  /** Opens one browser connection inside this sandbox; over maxConnections it is a typed limit error. */
  connect(name: string): number {
    const entry = this.running(name);
    const next = entry.usage.connections + 1;
    if (next > entry.limits.maxConnections) {
      throw this.exhausted(name, "connections_exhausted", "maxConnections", entry.limits.maxConnections, next);
    }
    entry.usage.connections = next;
    return next;
  }

  disconnect(name: string): void {
    const entry = this.sandboxes.get(name);
    if (entry && entry.usage.connections > 0) entry.usage.connections -= 1;
  }

  /** Adds bandwidth demand for this sandbox; past its bandwidth limit it is a typed limit error. */
  useBandwidth(name: string, kbps: number): void {
    const entry = this.running(name);
    if (!Number.isFinite(kbps) || kbps <= 0) {
      throw new SandboxLimitError("invalid_limit", "bandwidthKbps", "bandwidth demand must be a positive number");
    }
    const demand = entry.usage.bandwidthKbps + kbps;
    if (demand > entry.limits.bandwidthKbps) {
      throw this.exhausted(name, "bandwidth_exhausted", "bandwidthKbps", entry.limits.bandwidthKbps, demand);
    }
    entry.usage.bandwidthKbps = demand;
  }

  useResources(name: string, use: Partial<Pick<SandboxLimits, "cpus" | "memoryMb" | "diskMb">>): void {
    const entry = this.running(name);
    const add = { cpus: use.cpus ?? 0, memoryMb: use.memoryMb ?? 0, diskMb: use.diskMb ?? 0 };
    for (const field of ["cpus", "memoryMb", "diskMb"] as const) {
      if (!Number.isFinite(add[field]) || add[field] < 0) {
        throw new SandboxLimitError("invalid_limit", field, field + " demand must be a non-negative number");
      }
    }
    const next = {
      cpus: entry.usage.cpus + add.cpus,
      memoryMb: entry.usage.memoryMb + add.memoryMb,
      diskMb: entry.usage.diskMb + add.diskMb,
    };
    if (next.cpus > entry.limits.cpus) {
      throw this.exhausted(name, "cpu_exhausted", "cpus", entry.limits.cpus, next.cpus);
    }
    if (next.memoryMb > entry.limits.memoryMb) {
      throw this.exhausted(name, "memory_exhausted", "memoryMb", entry.limits.memoryMb, next.memoryMb);
    }
    if (next.diskMb > entry.limits.diskMb) {
      throw this.exhausted(name, "disk_exhausted", "diskMb", entry.limits.diskMb, next.diskMb);
    }
    entry.usage.cpus = next.cpus;
    entry.usage.memoryMb = next.memoryMb;
    entry.usage.diskMb = next.diskMb;
  }

  /** Drives this sandbox's usage to every declared limit, like a greedy tenant, leaving other sandboxes untouched. */
  saturate(name: string): void {
    const entry = this.running(name);
    entry.usage = {
      connections: entry.limits.maxConnections,
      bandwidthKbps: entry.limits.bandwidthKbps,
      cpus: entry.limits.cpus,
      memoryMb: entry.limits.memoryMb,
      diskMb: entry.limits.diskMb,
    };
  }

  resetUsage(name: string): void {
    const entry = this.sandboxes.get(name);
    if (entry) entry.usage = emptyUsage();
  }

  health(name: string): SandboxHealth {
    const entry = this.sandboxes.get(name);
    if (!entry) return { name, state: "missing", ok: false, saturated: false };
    return { name, state: entry.state, ok: entry.state === "running", saturated: isSaturated(entry) };
  }

  private running(name: string): FakeSandboxEntry {
    const entry = this.sandboxes.get(name);
    if (!entry) throw new Error("sandbox " + name + " is missing");
    if (entry.state !== "running") throw new Error("sandbox " + name + " is " + entry.state);
    return entry;
  }

  private exhausted(
    name: string,
    code: "connections_exhausted" | "bandwidth_exhausted" | "cpu_exhausted" | "memory_exhausted" | "disk_exhausted",
    resource: keyof SandboxLimits,
    limit: number,
    demand: number,
  ): SandboxLimitError {
    return new SandboxLimitError(
      code,
      resource,
      "sandbox " + name + ": " + resource + " exhausted (limit " + limit + ", demand " + demand + ")",
      limit,
      demand,
    );
  }

  private info(name: string): SandboxInfo {
    const entry = this.sandboxes.get(name);
    if (!entry) return { name, state: "missing", edge: null, detail: "not found" };
    const edge =
      entry.state === "running" && !this.options.omitEdgePort
        ? { host: "127.0.0.1", port: entry.spec.edgePort }
        : null;
    const detail = edge === null && entry.state === "running" ? "edge port not published" : entry.detail;
    return { name, state: entry.state, edge, ...(detail ? { detail } : {}) };
  }
}

function isSaturated(entry: FakeSandboxEntry): boolean {
  return (
    entry.usage.connections >= entry.limits.maxConnections &&
    entry.usage.bandwidthKbps >= entry.limits.bandwidthKbps &&
    entry.usage.cpus >= entry.limits.cpus &&
    entry.usage.memoryMb >= entry.limits.memoryMb &&
    entry.usage.diskMb >= entry.limits.diskMb
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
