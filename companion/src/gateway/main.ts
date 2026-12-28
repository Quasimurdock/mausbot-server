// The gateway process: one web identity, one sandbox, one session. It dials the host, hands each open session to a
// fresh loopback bridge, and lets the edge authenticate and proxy browsers onto that bridge's current endpoint.
import { unlinkSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { TRANSPORT_DIRECT } from "../e2e/noise.ts";
import { dial } from "../e2e/phone.ts";
import type { E2ESession } from "../e2e/session.ts";
import { upgradePhoneToWebRtc, type CarrierLoader } from "../e2e/webrtc-carrier.ts";
import { LoopbackOriginBridge, type BridgeEndpoint, type BridgeSession } from "./bridge.ts";
import {
  ConfigError,
  configFromEnv,
  parseConfig,
  readInjectedConfigFile,
  summarize,
  type ConfigFileAccess,
  type GatewayConfig,
} from "./config.ts";
import { listenEdge, type ListeningEdgeServer } from "./edge.ts";
import { listenHealth, type ListeningHealthServer } from "./health.ts";
import {
  GatewayAlerts,
  GatewayMetrics,
  gatewayLogFor,
  identityLabel,
  jsonLog,
  type Log,
} from "./observability.ts";
import { GatewayRuntime, type CarrierStart, type PhoneSession } from "./runtime.ts";
import type { GatewayStatus } from "./status.ts";

export type { Log } from "./observability.ts";
export { jsonLog } from "./observability.ts";

const EXIT_CONFIG = 2;

function phoneDial(config: GatewayConfig) {
  return async (): Promise<PhoneSession> =>
    dial({
      url: config.hostUrl,
      transportByte: TRANSPORT_DIRECT,
      remoteStatic: config.secrets.remoteStatic,
      psk: config.secrets.psk,
      app: config.app,
    });
}

export interface CarrierUpgradeOptions {
  /** Tests inject a fake carrier; production resolves the platform WebRTC implementation on the first offer. */
  readonly load?: CarrierLoader;
  readonly attemptTimeoutMs?: number;
}

/**
 * GW-502: the runtime's carrier hook when the bundle turns the carrier on, or undefined for the pure WebSocket
 * path. When off, no WebRTC implementation is ever loaded for this gateway.
 */
export function carrierUpgrade(config: GatewayConfig, log: Log, options: CarrierUpgradeOptions = {}): CarrierStart | undefined {
  if (!config.carrier) return undefined;
  return (session, report) => {
    upgradePhoneToWebRtc(session as unknown as E2ESession<never>, {
      ...(options.load ? { load: options.load } : {}),
      ...(options.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
      onPhase: report,
      onError: () => log("carrier_attempt_failed", { identity: identityLabel(config.identityId) }),
    });
  };
}

export interface RunningGateway {
  readonly runtime: GatewayRuntime;
  readonly edge: ListeningEdgeServer;
  readonly health: ListeningHealthServer;
  stop(): Promise<void>;
}

interface ActiveBridge {
  readonly bridge: LoopbackOriginBridge;
  endpoint: BridgeEndpoint | null;
}

const restartCountFromEnv = (): number => {
  const value = Number(process.env.OMB_GATEWAY_RESTARTS ?? "0");
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
};

/** Starts the state machine, the edge and the health listener; resolves once all ports are bound. */
export async function startGateway(config: GatewayConfig, log: Log = jsonLog): Promise<RunningGateway> {
  const emit = gatewayLogFor(config, log);
  const identity = identityLabel(config.identityId);
  const restarts = restartCountFromEnv();
  const metrics = new GatewayMetrics();
  if (restarts > 0) metrics.recordRestart(config.identityId, restarts);
  const alerts = new GatewayAlerts({ identityId: config.identityId, clock: () => Date.now(), log: emit, metrics });
  let active: ActiveBridge | null = null;
  const runtime = new GatewayRuntime({
    dial: phoneDial(config),
    carrier: carrierUpgrade(config, emit),
    onStatus: (status: GatewayStatus) => {
      metrics.observeStatus(config.identityId, status);
      emit("session", {
        identity,
        state: status.state,
        attempt: status.attempt,
        close: status.lastCloseCode,
        carrier: status.carrier,
      });
      alerts.observe(status);
    },
    attach: (session) => {
      const bridge = new LoopbackOriginBridge();
      const entry: ActiveBridge = { bridge, endpoint: null };
      active = entry;
      let released = false;
      // A bridge is single-use, so every open session gets its own loopback listener and secret.
      bridge.start(session as unknown as BridgeSession).then(
        (endpoint) => {
          if (released || active !== entry) {
            void bridge.close();
            return;
          }
          entry.endpoint = endpoint;
          emit("bridge_started", { identity, port: endpoint.port });
        },
        () => {
          if (active === entry) active = null;
          emit("bridge_start_failed", { identity });
        },
      );
      return {
        close: async () => {
          if (released) return;
          released = true;
          if (active === entry) active = null;
          entry.endpoint = null;
          await bridge.close();
        },
      };
    },
  });
  const edge = await listenEdge({
    config,
    status: () => runtime.status(),
    endpoint: () => active?.endpoint ?? null,
    log: emit,
  });
  const health = await listenHealth({
    config,
    status: () => runtime.status(),
    now: () => Date.now(),
    restarts: () => restarts,
    metrics: () => metrics.snapshot(config.identityId),
  });
  const summary = summarize(config);
  emit("gateway_started", {
    identity,
    host: summary.host,
    app: summary.app,
    carrier: summary.carrier,
    hostKeyId: summary.hostKeyId,
    healthPort: health.port,
    edgePort: edge.port,
  });
  runtime.start();
  return {
    runtime,
    edge,
    health,
    stop: async () => {
      const bridge = active?.bridge;
      runtime.stop();
      if (active) {
        active.endpoint = null;
        active = null;
      }
      await Promise.all([edge.close(), health.close(), bridge?.close()]);
      emit("gateway_stopped", { identity });
    },
  };
}

/** Reads the bundle the sandbox injected, starts the gateway, and turns SIGTERM into a clean close. */
export async function runGateway(
  env: Record<string, string | undefined> = process.env,
  log: Log = jsonLog,
  access: ConfigFileAccess = {},
): Promise<RunningGateway> {
  let config: GatewayConfig;
  try {
    config = parseConfig(configFromEnv(env, (path) => readInjectedConfigFile(path, access)));
  } catch (error) {
    if (error instanceof ConfigError) {
      // The field is named, the value never is: a bundle in a log is a bundle leaked.
      process.stderr.write(`${JSON.stringify({ event: "config_invalid", code: error.code, field: error.field, detail: error.message })}\n`);
      process.exit(EXIT_CONFIG);
    }
    throw error;
  }
  const emit = gatewayLogFor(config, log);
  const configFile = env.OMB_GATEWAY_CONFIG_FILE;
  if (configFile) {
    try {
      (access.unlink ?? unlinkSync)(configFile);
    } catch {
      emit("config_unlink_failed", { level: "warn", field: "OMB_GATEWAY_CONFIG_FILE" });
    }
  }
  const running = await startGateway(config, emit);
  const shutdown = (signal: string) => {
    emit("signal", { signal });
    // Five seconds, then leave: a browser tunnel stuck open must not keep the sandbox alive.
    const force = setTimeout(() => process.exit(0), 5_000);
    force.unref?.();
    void running.stop().then(() => process.exit(0));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  return running;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void runGateway();
}
