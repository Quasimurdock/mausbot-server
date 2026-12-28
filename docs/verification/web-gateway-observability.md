# Web gateway observability and audit (GW-606): verification record

**Status: done — unit tests with fakes and a fake clock passed on 2026-12-28.** No external alerting system is
claimed: the alert signal is a structured warning plus a `/metrics` counter that a controller or a test can assert on.

## What was built

| File | Role |
|---|---|
| `companion/src/gateway/observability.ts` | redacting structured logger (`createGatewayLog`, `gatewayLogFor`, `redactLogEvent`, `jsonLog`), `GatewayMetrics`, `GatewayAlerts` (not-ready budget) |
| `companion/src/gateway/lifecycle-audit.ts` | `LifecycleAuditor` writing provisioning/revoke/rotation/lease/start/stop rows through the GW-601 `audit` table, `deviceAuditSink`, `leaseAuditBridge` (audit + lease-switch counter) |
| `companion/src/gateway/status.ts` | `GatewayMetricCounters` and new `/metrics` series: `omb_gateway_not_ready`, `omb_gateway_sandboxes_not_ready`, `omb_gateway_lease_switches_total`, `omb_gateway_alerts_total` (existing restarts/reconnects counters kept) |
| `companion/src/gateway/health.ts` | `HealthDeps.metrics` feeds GW-606 counters into the existing `/metrics` path |
| `companion/src/gateway/main.ts` | wraps the process log with `gatewayLogFor`; session logs carry `identity`, `state`, `close`, `carrier`, `attempt`; wires metrics + alerts |
| `companion/src/gateway/reconcile.ts` | reconcile log names the identity by its short label; optional `audit` hook per pass |
| `companion/src/gateway/provision.ts` | `provisionDevice` accepts a `DeviceAuditSink` and emits `gateway.device.provisioned` alongside revoke/rotate |
| `companion/test/gateway/observability.test.ts` | 9 unit tests: redaction, metrics, alert budget, lifecycle audit rows + lease switch |

## Identity reference (chosen once, documented)

Every log line, metric label and lifecycle audit row names a subject **only** by
`shortLabel(id)` from `status.ts`: the first 8 hex characters of `SHA-256("omb-gw id v1 " + id)`. It is deterministic,
distinct per identity and irreversible. The raw `identityId`, `deviceId`, device name, psk, transport key, bridge
secret, cookie and token never appear. `LifecycleAuditor` writes that short label into both `audit.identity_id` and
`audit.detail.label`; `summarize(config)` is unchanged (it is a config summary, not a log sink) and `startGateway`
logs only the label plus host/app/carrier/`hostKeyId`/ports.

## Structured logging and redaction

`gatewayLogFor(config, sink)` wraps the sink with the gateway's own identity, device id, cookie name, psk and
transport static key as needles (base64url and hex forms). `redactLogEvent` then:

- validates the event name against `^[a-z][a-z0-9_]{0,79}$` (otherwise `invalid_event`);
- drops fields named `identityId` / `deviceId` or matching `psk|secret|token|cookie|authorization|bearer|password|passwd|credential|jwt|api_key` at any depth;
- replaces any string containing a known needle or matching a secret shape (`omb_…`, 43+ base64url chars, JWT three-part, PEM private key, `Bearer …`) with `[redacted]`;
- preserves only primitives/objects/arrays; `jsonLog` applies the same shape-based redaction even with no config in hand.

The `session` event carries only `identity` (short label), `state`, `attempt` (retry count), `close`
(`lastCloseCode`), and `carrier`.

## Metrics on the existing `/metrics` path

| Series | Type | Labels | Meaning |
|---|---|---|---|
| `omb_gateway_not_ready` | gauge | `identity` | 1 when this identity's sandbox/session is not ready |
| `omb_gateway_sandboxes_not_ready` | gauge | — | count of observed sandboxes that are not ready |
| `omb_gateway_restarts_total` | counter | `identity` | controller-recorded restarts (existing) |
| `omb_gateway_reconnects_total` | counter | `identity` | sessions opened after the first (existing) |
| `omb_gateway_lease_switches_total` | counter | `identity` | acquisitions where the owner host changed from the previous acquisition |
| `omb_gateway_alerts_total` | counter | `identity`, `reason` | alert conditions that fired (`not_ready_too_long`) |

`GatewayMetrics` keeps raw ids in memory only and renders through `shortLabel`; `renderMetrics` falls back to the
status/restart-count inputs when no counters are supplied, so existing callers and tests keep working.

## Alert signal

`GatewayAlerts.observe(status)` starts a not-ready clock on the first non-open status, and once
`now - since >= budgetMs` (default 60 s) emits one structured warning event `gateway_not_ready_too_long` with
`{ level: "warn", alert: "not_ready_too_long", at, identity, state, carrier, close, attempt, notReadyMs, budgetMs }`,
increments `omb_gateway_alerts_total{reason="not_ready_too_long"}`, and returns the same signal for tests. A status of
`open` resets the clock so a later episode fires again. `startGateway` awaits nothing: the alert is driven from
`onStatus`, hence fake-clock testable.

## Lifecycle audit (state-db `audit` table)

`LifecycleAuditor` wraps `store.appendAudit(event, detail, identityId, at)` from `GatewayStateDb` (GW-601) through a
narrow `AuditStore` interface. Rows written:

| Lifecycle | Event | Written by |
|---|---|---|
| provisioning | `gateway.device.provisioned` | `provisionDevice({ audit: deviceAuditSink(auditor) })` |
| revoke | `gateway.device.revoked` | `revokeProvisionedDevice({ audit: deviceAuditSink(auditor) })` |
| rotation | `gateway.device.rotated` | `rotateProvisionedDevice({ audit: deviceAuditSink(auditor) })` |
| lease acquire (and other lease events) | `lease_acquired` / `lease_renewed` / … | `IdentityLeaseManager({ audit: leaseAuditBridge({ auditor, metrics }) })` |
| start / stop / removed | `gateway.started` / `gateway.stopped` / `gateway.removed` | `Reconciler({ audit: (entry) => auditor.reconcile(entry) })` |

Each row stores the short label (8 hex) in `identity_id` and `detail.label`, plus fixed codes/numbers/host ids only
(`hostId`, `epoch`, `ownerHost`, `reason`, `action`, `state`, `generation`, `failures`). No token, psk, cookie or
free-form device name is written; `GatewayStateDb`'s own `assertSecretFree` guard remains a second line of defence.

### Integration point outside the gateway directory

`companion/src/registry.ts` was **not** edited (GW-604 ownership). The controller's one-line wiring is to construct
one `LifecycleAuditor({ store: stateDb })` and pass `deviceAuditSink(auditor)` to the provisioning/revoke/rotate call
that already references the registry-backed `devices.json`, `leaseAuditBridge({ auditor, metrics })` to
`IdentityLeaseManager`, and `(entry) => auditor.reconcile(entry)` to `Reconciler`. `listenHealth` accepts
`metrics: () => metrics.snapshot(identityId)`.

## Unit tests

Command: `npx vitest run companion/test/gateway/observability.test.ts --reporter=dot` → **9 passed**.

Redaction test names (vitest full names, `GW-606 structured log redaction > …`):

- `redacts psk, bridge secret, cookie, token, jwt and the raw identity from every log field`
- `redacts secret-shaped values even when the field name is innocuous or nested`
- `jsonLog redacts secret-shaped text without being given the config`
- `startGateway logs only the short label, state, close code, carrier and retry count`

Remaining tests:

- `GW-606 metrics counters > counts not-ready sandboxes, restarts, reconnects and lease switches under the short label`
- `GW-606 metrics counters > exposes the counters on the existing /metrics path and never the raw identity`
- `GW-606 not-ready alert signal > fires one structured warning past the budget and re-arms after the session recovers`
- `GW-606 lifecycle audit > writes secret-free audit rows for provisioning, rotation, revoke, lease acquire, start and stop`
- `GW-606 lifecycle audit > counts a lease switch when another host takes the lease, through the same audit bridge`

Everything uses a fake clock and fakes/in-memory `GatewayStateDb(":memory:")`; the only loopback listener is the
existing `listenHealth` on port 0, closed in `finally`. No real secret, sandbox, VM or external alerting system is
involved.

## Commands run (2026-12-28)

```sh
# new GW-606 tests
npx vitest run companion/test/gateway/observability.test.ts --reporter=verbose
# → 9 passed

# the gateway tests that touch the edited modules
npx vitest run companion/test/gateway/observability.test.ts companion/test/gateway/health.test.ts \
  companion/test/gateway/runtime.test.ts companion/test/gateway/reconcile.test.ts \
  companion/test/gateway/state-db.test.ts companion/test/gateway/provision.test.ts \
  companion/test/gateway/revoke.test.ts companion/test/gateway/lease.test.ts \
  companion/test/gateway/inject.test.ts companion/test/gateway/config.test.ts --reporter=dot
# → 10 files passed, 143 passed | 1 skipped

# baseline before the change: 264 passed | 5 skipped (host-agent.test.ts also failed in this sandbox because
# `git status` refuses "dubious ownership"; environmental, unchanged by this work)
npx vitest run companion/test/gateway --reporter=dot
# → 305 passed | 5 skipped; 2 file-level failures, neither in GW-606 code:
#   1. host-agent.test.ts git-status check (same dubious-ownership failure as the baseline)
#   2. security.test.ts GW-702 argv assertion: a concurrent limits change in microsandbox.ts applies
#      limitsForSpec() inside ensure() while the test compares against createArgs(spec) without limits

# typecheck and lint
npx tsc -p tsconfig.companion.build.json
# → exit 0, zero errors
npx oxlint --deny-warnings companion/src/gateway/observability.ts companion/src/gateway/lifecycle-audit.ts \
  companion/src/gateway/status.ts companion/src/gateway/health.ts companion/src/gateway/main.ts \
  companion/src/gateway/reconcile.ts companion/src/gateway/provision.ts \
  companion/test/gateway/observability.test.ts
# → exit 0, zero warnings
```

## Not claimed

- No Prometheus server, alertmanager or external notification is configured or tested; the signal is the structured
  log line `gateway_not_ready_too_long` and `omb_gateway_alerts_total`.
- No live sandbox/VM/real host run: the real network paths remain behind the existing opt-in flags and are unchanged.
- Provisioning/revoke/rotation audit rows are written only when a caller supplies the `audit` sink (`provisionDevice`
  gained the optional `audit` field; the CLI keeps its existing single stderr line so existing CLI contracts hold).
