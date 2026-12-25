// The gateway process: one web identity, one sandbox, one session. It holds no browser-facing listener of its own
// yet (that is the edge proxy), so what it does now is dial the host, stay connected, and report honestly.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { TRANSPORT_DIRECT } from "../e2e/noise.ts";
import { dial } from "../e2e/phone.ts";
import { upgradePhoneToWebRtc } from "../e2e/webrtc-carrier.ts";
import { ConfigError, configFromEnv, parseConfig, summarize, type GatewayConfig } from "./config.ts";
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
  readonly health: ListeningHealthServer;
  stop(): Promise<void>;
}

/** Starts the state machine and the health listener; resolves once the health port is bound. */
export async function startGateway(config: GatewayConfig, log: Log = jsonLog): Promise<RunningGateway> {
  let running: GatewayRuntime | null = null;
  const runtime = new GatewayRuntime({
    dial: phoneDial(config, () => running, log),
    onStatus: (status: GatewayStatus) => log("session", { state: status.state, attempt: status.attempt, close: status.lastCloseCode }),
  });
  running = runtime;
  const restarts = Number(process.env.OMB_GATEWAY_RESTARTS ?? "0");
  const health = await listenHealth({
    config,
    status: () => runtime.status(),
    now: () => Date.now(),
    restarts: () => (Number.isFinite(restarts) ? restarts : 0),
  });
  log("gateway_started", { ...summarize(config), healthPort: health.port });
  runtime.start();
  return {
    runtime,
    health,
    stop: async () => {
      runtime.stop();
      await health.close();
      log("gateway_stopped");
    },
  };
}

/** Reads the bundle the sandbox injected, starts the gateway, and turns SIGTERM into a clean close. */
export async function runGateway(env: Record<string, string | undefined> = process.env, log: Log = jsonLog): Promise<RunningGateway> {
  let config: GatewayConfig;
  try {
    config = parseConfig(configFromEnv(env, (path) => readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof ConfigError) {
      // The field is named, the value never is: a bundle in a log is a bundle leaked.
      process.stderr.write(`${JSON.stringify({ event: "config_invalid", code: error.code, field: error.field, detail: error.message })}\n`);
      process.exit(EXIT_CONFIG);
    }
    throw error;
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
