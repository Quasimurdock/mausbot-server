// The gateway process: one web identity, one sandbox, one session. It dials the host, hands each open session to a
// fresh loopback bridge, and lets the edge authenticate and proxy browsers onto that bridge's current endpoint.
import { unlinkSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { TRANSPORT_DIRECT } from "../e2e/noise.ts";
import { dial } from "../e2e/phone.ts";
import { upgradePhoneToWebRtc } from "../e2e/webrtc-carrier.ts";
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
import { GatewayRuntime, type PhoneSession } from "./runtime.ts";
import type { GatewayStatus } from "./status.ts";

/** One JSON line per event: the sandbox log is the only place a run can be reconstructed from. */
export type Log = (event: string, fields?: Record<string, unknown>) => void;

export const jsonLog: Log = (event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
};

const EXIT_CONFIG = 2;

function phoneDial(config: GatewayConfig, runtime: () => GatewayRuntime | null, log: Log) {
  return async (): Promise<PhoneSession> => {
    const session = await dial({
      url: config.hostUrl,
      transportByte: TRANSPORT_DIRECT,
      remoteStatic: config.secrets.remoteStatic,
      psk: config.secrets.psk,
      app: config.app,
    });
    if (config.carrier) {
      // Optional: a missing native module only logs and leaves the session on the WebSocket.
      upgradePhoneToWebRtc(session, {
        onPhase: (phase) => runtime()?.setCarrier(phase),
        onError: () => log("carrier_attempt_failed"),
      });
    }
    return session;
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

/** Starts the state machine, the edge and the health listener; resolves once all ports are bound. */
export async function startGateway(config: GatewayConfig, log: Log = jsonLog): Promise<RunningGateway> {
  let running: GatewayRuntime | null = null;
  let active: ActiveBridge | null = null;
  const runtime = new GatewayRuntime({
    dial: phoneDial(config, () => running, log),
    onStatus: (status: GatewayStatus) => log("session", { state: status.state, attempt: status.attempt, close: status.lastCloseCode }),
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
          log("bridge_started", { port: endpoint.port });
        },
        () => {
          if (active === entry) active = null;
          log("bridge_start_failed");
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
  running = runtime;
  const edge = await listenEdge({
    config,
    status: () => runtime.status(),
    endpoint: () => active?.endpoint ?? null,
    log,
  });
  const restarts = Number(process.env.OMB_GATEWAY_RESTARTS ?? "0");
  const health = await listenHealth({
    config,
    status: () => runtime.status(),
    now: () => Date.now(),
    restarts: () => (Number.isFinite(restarts) ? restarts : 0),
  });
  log("gateway_started", { ...summarize(config), healthPort: health.port, edgePort: edge.port });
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
      log("gateway_stopped");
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
  const configFile = env.OMB_GATEWAY_CONFIG_FILE;
  if (configFile) {
    try {
      (access.unlink ?? unlinkSync)(configFile);
    } catch {
      log("config_unlink_failed", { level: "warn", field: "OMB_GATEWAY_CONFIG_FILE" });
    }
  }
  const running = await startGateway(config, log);
  const shutdown = (signal: string) => {
    log("signal", { signal });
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
