// GW-404: the real provider — one identity's gateway in its own micro VM, driven through the `msb` CLI.
//
// Why the CLI and not the SDK: `msb` is the pinned runtime (0.8.7, verified by GW-003) and it is the same binary the
// operator has, so a bug reproduces by hand with one command. The SDK is a thin wrapper over the same daemon, and it
// would put a native dependency inside this process. The CLI is spawned with an argv array (never a shell string), so
// an identity id cannot become a flag.
//
// Everything in this file is secret-free by construction: the enrollment bundle is injected after the VM exists
// (GW-402), and no command here carries it.
import {
  EnrollmentInjectionError,
  EnrollmentInjector,
  type EnrollmentBundle,
  type EnrollmentBundleProvider,
} from "./inject.ts";
import { msbRunner, type CommandRunner } from "./inject-msb.ts";
import { limitsForSpec } from "./limits.ts";
import {
  egressRules,
  IDENTITY_LABEL,
  sandboxName,
  type SandboxEndpoint,
  type SandboxInfo,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from "./sandbox.ts";

export { msbRunner } from "./inject-msb.ts";
export type { CommandResult, CommandRunner } from "./inject-msb.ts";

export interface MicrosandboxOptions {
  readonly runner?: CommandRunner;
  /** Per-command budget. A cold create with a cold image pull is the slow case. */
  readonly timeoutMs?: number;
  /** Host interface the edge port is published on. Loopback in the MVP. */
  readonly bindHost?: string;
  /** Controller-owned bundle lookup for GW-402; absent by default, so the provider stays secret-free. */
  readonly bundleProvider?: EnrollmentBundleProvider;
  /** Custom injector for tests; production builds one over the same runner and timeout. */
  readonly injector?: EnrollmentInjector;
  /** Guest user that owns the injected file and runs the gateway process. */
  readonly sandboxUser?: string;
  /** Guest path of the injected bundle; `/run/omb-gateway/config.json` by default. */
  readonly gatewayConfigPath?: string;
}

/** How a runtime `status` string maps onto our four observable states. */
export function mapState(raw: string | undefined): SandboxState {
  switch ((raw ?? "").toLowerCase()) {
    case "running":
      return "running";
    case "stopped":
    case "paused":
    case "exited":
      return "stopped";
    case "starting":
    case "pending":
    case "created":
      return "starting";
    case "failed":
    case "crashed":
      return "failed";
    default:
      return "missing";
  }
}

/**
 * The argv for one create. Read it top to bottom as the policy:
 * fixed image, deterministic name, our label, **no network by default**, then exactly the egress allowlist, the
 * edge port published to loopback only, and the sandbox resource limits (DEFAULT_SANDBOX_LIMITS when the spec does
 * not declare them).
 *
 * `spec.image` must be a fully qualified reference already in the runtime's cache. A bare Docker Hub name
 * (`alpine:latest`) makes `msb` try that registry, and where Docker Hub is unreachable it waits with no output
 * until the command timeout.
 */
export function createArgs(spec: SandboxSpec, bindHost = "127.0.0.1"): string[] {
  const name = sandboxName(spec.identityId);
  const rules = egressRules(spec);
  const args = [
    "create",
    spec.image,
    "--name",
    name,
    "--label",
    `${IDENTITY_LABEL}=${spec.identityId}`,
    "--no-net",
    ...rules.flatMap((rule) => ["--net-rule", rule]),
    "-p",
    `${bindHost}:${spec.edgePort}:${spec.edgePort}`,
  ];
  const limits = limitsForSpec(spec);
  args.push("-c", String(limits.cpus));
  args.push("-m", `${limits.memoryMb}M`);
  args.push("--root-disk", `${limits.diskMb}M`);
  args.push("--max-tcp-connections", String(limits.maxConnections));
  args.push("--net-egress-bandwidth", `${limits.bandwidthKbps}K`);
  args.push("--net-ingress-bandwidth", `${limits.bandwidthKbps}K`);
  return args;
}

/** Pull the published edge endpoint out of `msb inspect --format json`. */
export function edgeFromInspect(raw: unknown, guestPort: number): SandboxEndpoint | null {
  const ports = (raw as { active_config?: { network?: { ports?: unknown } } })?.active_config?.network?.ports;
  if (!Array.isArray(ports)) return null;
  for (const entry of ports) {
    const port = entry as { guest_port?: number; host_port?: number; host_bind?: string; protocol?: string };
    if (port.guest_port !== guestPort) continue;
    if ((port.protocol ?? "tcp") !== "tcp") continue;
    if (!port.host_port) continue;
    return { host: port.host_bind ?? "127.0.0.1", port: port.host_port };
  }
  return null;
}

export class MicrosandboxProvider implements SandboxProvider {
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly bindHost: string;
  private readonly bundleProvider: EnrollmentBundleProvider | null;
  private readonly injector: EnrollmentInjector | null;

  constructor(options: MicrosandboxOptions = {}) {
    this.runner = options.runner ?? msbRunner();
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.bundleProvider = options.bundleProvider ?? null;
    this.injector =
      options.bundleProvider !== undefined
        ? options.injector ??
          new EnrollmentInjector({
            runner: this.runner,
            timeoutMs: this.timeoutMs,
            sandboxUser: options.sandboxUser,
            configPath: options.gatewayConfigPath,
          })
        : null;
  }

  /**
   * Adopt, start or create — in that order. A second call while the VM is running issues no mutation at all, which is
   * what makes the reconcile loop cheap and safe to run every few seconds.
   */
  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    const name = sandboxName(spec.identityId);
    const current = await this.inspect(name);
    let info: SandboxInfo;
    if (current.state === "running") {
      info = current;
    } else if (current.state === "stopped") {
      info = await this.start(name);
    } else if (current.state === "starting") {
      info = current;
    } else {
      if (current.state === "failed") {
        // A failed VM keeps its disk, and a gateway that died on a bad bundle would die again. Replace it.
        await this.remove(name);
      }
      const created = await this.runner.run(createArgs(spec, this.bindHost), this.timeoutMs);
      if (created.code !== 0) {
        return {
          name,
          state: "failed",
          edge: null,
          detail: created.spawnError ? `msb unavailable: ${created.spawnError}` : firstLine(created.stderr),
        };
      }
      info = await this.inspect(name, spec.edgePort);
    }
    if (info.state !== "running") return info;
    return this.afterRunning(spec.identityId, info);
  }

  /**
   * GW-402: the bundle comes from the controller's secret store, never from `SandboxSpec`. It is injected and the
   * gateway process is started only after the VM is running; without a bundle provider this is a no-op.
   */
  private async afterRunning(identityId: string, info: SandboxInfo): Promise<SandboxInfo> {
    const provide = this.bundleProvider;
    if (!provide) return info;
    let bundle: EnrollmentBundle | null;
    try {
      bundle = await provide(identityId);
    } catch (error) {
      return this.failEnrollment(info, `enrollment bundle unavailable: ${errorName(error)}`);
    }
    if (bundle === null || this.injector === null) return info;
    try {
      await this.injector.inject({ sandboxName: info.name, bundle });
      await this.injector.start({ sandboxName: info.name });
      return info;
    } catch (error) {
      const reason = error instanceof EnrollmentInjectionError ? error.message : errorName(error);
      return this.failEnrollment(info, `enrollment injection failed: ${reason}`);
    }
  }

  private async failEnrollment(info: SandboxInfo, detail: string): Promise<SandboxInfo> {
    // Leave the VM stopped so the next reconcile pass sees `stopped` and retries rather than adopting a live VM whose
    // gateway never received a bundle.
    try {
      await this.runner.run(["stop", info.name], this.timeoutMs);
    } catch {
      // The failed result below is still the answer the caller needs.
    }
    return { name: info.name, state: "failed", edge: null, detail };
  }

  async start(name: string): Promise<SandboxInfo> {
    const started = await this.runner.run(["start", name], this.timeoutMs);
    if (started.code !== 0) {
      return { name, state: "failed", edge: null, detail: firstLine(started.stderr) };
    }
    return this.inspect(name);
  }

  async stop(name: string): Promise<void> {
    await this.runner.run(["stop", name], this.timeoutMs);
  }

  async remove(name: string): Promise<void> {
    // Stop first: `rm` on a running sandbox is refused by the runtime, and a removed identity must not keep running.
    await this.runner.run(["stop", name], this.timeoutMs);
    await this.runner.run(["rm", name], this.timeoutMs);
  }

  async inspect(name: string, guestPort?: number): Promise<SandboxInfo> {
    const result = await this.runner.run(["inspect", name, "--format", "json"], this.timeoutMs);
    if (result.code !== 0) {
      // "not found" is the normal missing case, not an error: the runtime exits non-zero for it.
      return { name, state: "missing", edge: null };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return { name, state: "failed", edge: null, detail: "unreadable msb inspect output" };
    }
    const raw = parsed as { status?: string; active_config?: { network?: { ports?: unknown } } };
    const state = mapState(raw.status);
    const port = guestPort ?? publishedGuestPort(raw);
    const edge = state === "running" && port !== undefined ? edgeFromInspect(parsed, port) : null;
    return {
      name,
      state,
      edge,
      ...(state === "running" && edge === null ? { detail: "edge port not published" } : {}),
    };
  }
}

/** When the caller does not pass the guest port, assume the only published tcp port is it. */
function publishedGuestPort(raw: unknown): number | undefined {
  const ports = (raw as { active_config?: { network?: { ports?: unknown } } })?.active_config?.network?.ports;
  if (!Array.isArray(ports)) return undefined;
  const tcp = ports
    .map((entry) => entry as { guest_port?: number; protocol?: string })
    .filter((entry) => (entry.protocol ?? "tcp") === "tcp" && typeof entry.guest_port === "number");
  return tcp.length === 1 ? tcp[0].guest_port : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error && error.name.length > 0 && error.name.length <= 60 ? error.name : "error";
}

/** One stable, secret-free line for the operator log: the runtime's own message, trimmed. */
function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("→"))
    .pop();
  return line ?? "msb failed with no message";
}
