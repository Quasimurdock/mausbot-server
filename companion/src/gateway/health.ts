// The gateway's own HTTP surface: liveness, readiness and metrics. Only the sandbox and the controller reach it,
// so it never answers a browser and never says anything an unauthenticated caller could use to probe the host.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { GatewayConfig } from "./config.ts";
import { renderMetrics, type GatewayMetricCounters, type GatewayStatus } from "./status.ts";

export interface HealthDeps {
  readonly config: GatewayConfig;
  readonly status: () => GatewayStatus;
  readonly now: () => number;
  /** How many times the controller has recreated this sandbox, for the restart counter. */
  readonly restarts?: () => number;
  /** GW-606 counters (not-ready sandboxes, restarts, reconnects, lease switches, alerts), when the caller tracks them. */
  readonly metrics?: () => GatewayMetricCounters;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(payload);
}

/**
 * `/healthz` says the process is alive (the sandbox supervisor restarts on failure). `/readyz` says the host
 * session is open; a 503 carries the state so the controller can tell "still dialing" from "stopped for good".
 */
export function createHealthServer(deps: HealthDeps): Server {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = (request.url ?? "/").split("?")[0];
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return;
    }
    const status = deps.status();
    if (path === "/healthz") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("ok\n");
      return;
    }
    if (path === "/readyz") {
      if (status.state === "open") return json(response, 200, { state: status.state, carrier: status.carrier });
      return json(response, 503, {
        state: status.state,
        carrier: status.carrier,
        attempt: status.attempt,
        // A retired gateway never becomes ready again: the controller must re-provision, not wait.
        retryable: status.state !== "stopped",
      });
    }
    if (path === "/metrics") {
      const remote = request.socket.remoteAddress ?? "";
      if (!LOOPBACK.has(remote)) {
        json(response, 403, { error: "forbidden" });
        return;
      }
      const openedAt = status.openedAt;
      const counters = deps.metrics?.();
      const body = renderMetrics({
        config: deps.config,
        status,
        now: deps.now(),
        sessionAgeMs: openedAt === null ? 0 : Math.max(0, deps.now() - openedAt),
        restartCount: counters?.restarts ?? deps.restarts?.() ?? 0,
        ...(counters ? { counters } : {}),
      });
      response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
      response.end(body);
      return;
    }
    json(response, 404, { error: "not_found" });
  });
  // The edge is the only long-lived listener; a health request must never hold it open.
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  return server;
}

export interface ListeningHealthServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

/** Binds the health listener and resolves with the port it actually took (a configured 0 means "any"). */
export function listenHealth(deps: HealthDeps): Promise<ListeningHealthServer> {
  const server = createHealthServer(deps);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.config.health.port, deps.config.health.host, () => {
      server.removeListener("error", reject);
      const address = server.address() as AddressInfo | null;
      resolve({
        server,
        port: address?.port ?? deps.config.health.port,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
