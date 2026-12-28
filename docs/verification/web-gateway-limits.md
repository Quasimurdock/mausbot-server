# Web gateway resource limits and noisy-neighbour isolation (GW-702): verification record

**Status: done for the fake-provider and unit layer.** Every default number lives in one config module, a browser-facing
guard module is ready for the edge to call, a size-capped rotating log writer is ready for reconcile/health, and a fake
provider proves that one saturated identity leaves the others' health checks passing. `edge.ts` is **not** wired to the
guard in this change (another slice owns that file); the exact hook is listed below.

## What was built

| File | Role |
|---|---|
| `companion/src/gateway/limits.ts` | `SandboxLimits`, `DEFAULT_SANDBOX_LIMITS`, `SANDBOX_LIMIT_CEILING`, `SandboxLimitError`, `limitsForSpec`/`resolveSandboxLimits`/`parseSandboxLimits`; `EdgeGuardLimits`, `DEFAULT_EDGE_GUARD_LIMITS`, `EdgeLimitError`, `createEdgeGuard` (`checkHeaders`, `checkDeclaredBody`, `bodyLimiter`, `headerTimer`, `idleTimer`, `watchConnection`, `applyToServer`, `response`); `DEFAULT_LOG_ROTATION` |
| `companion/src/gateway/log-rotate.ts` | `RotatingLog`: append-only writer that rotates before a write would cross `maxBytes`, keeps `keep` files in total, never splits one record |
| `companion/src/gateway/sandbox.ts` | `SandboxSpec.limits?: SandboxLimits`; `FakeSandboxProvider` resolves and stores limits, tracks per-sandbox usage (`connect`, `useBandwidth`, `useResources`, `saturate`, `usage`, `limitsOf`, `health`) and throws `SandboxLimitError` on every over-limit operation |
| `companion/src/gateway/reconcile.ts` | `normalizeSpec`/`validateSpec`/`parseSpec` carry `limits` in the persisted wish (no default injection, so old specs round-trip unchanged); over-ceiling limits are a typed `SandboxLimitError` |
| `companion/src/gateway/state-db.ts` | `parseSpec` reads `limits` back from `identities.spec_json` |
| `companion/src/gateway/host-agent.ts` | `parseSpecBody` (exported for tests) accepts `limits`, resolves partial objects to complete limits and rejects bad ones with 400 `invalid_request` |
| `companion/src/gateway/microsandbox.ts` | `createArgs` maps the resolved limits onto `msb` flags: `-c`, `-m`, `--root-disk`, `--max-tcp-connections`, `--net-egress-bandwidth`, `--net-ingress-bandwidth` |
| `companion/test/gateway/limits.test.ts` | 18 tests: defaults/bounds, edge guardrails, timeouts on a fake clock, spec plumbing |
| `companion/test/gateway/log-rotate.test.ts` | 8 tests: threshold rotation, `keep` cap, oversized record, existing file, defaults, closed writer |
| `companion/test/gateway/isolation.test.ts` | 8 tests: typed over-limit errors, saturated identity vs. neighbour health and `/healthz`, reconcile beside a saturated sandbox, `msb` argv |

## Default numbers

### Sandbox limits (`DEFAULT_SANDBOX_LIMITS` / `SANDBOX_LIMIT_CEILING`)

| Resource | Field | Default | Ceiling | `msb create` flag |
|---|---|---|---|---|
| CPU | `cpus` | 1 vCPU | 64 | `-c <n>` |
| Memory | `memoryMb` | 512 MiB | 262 144 (256 GiB) | `-m <n>M` |
| Disk | `diskMb` | 2048 MiB (2 GiB) | 1 048 576 (1 TiB) | `--root-disk <n>M` |
| Connections | `maxConnections` | 128 | 65 535 | `--max-tcp-connections <n>` |
| Bandwidth | `bandwidthKbps` | 10 000 kbit/s (10 Mbit/s each way) | 10 000 000 | `--net-egress-bandwidth <n>K`, `--net-ingress-bandwidth <n>K` |

Precedence on `ensure`: `spec.limits` field → legacy `spec.cpus`/`spec.memoryMb` for those two resources → default.
`createArgs(spec)` resolves these itself, so a created sandbox is never unlimited. Every field must be a positive number
(integer for everything except `cpus`) at or below the ceiling; anything else throws `SandboxLimitError` with
`code: "invalid_limit"` and `resource` naming the field.

### Edge request guardrails (`DEFAULT_EDGE_GUARD_LIMITS`)

| Guardrail | Field | Default | Rejection |
|---|---|---|---|
| Request body size | `maxRequestBodyBytes` | 16 MiB (16 777 216) | 413 `body_too_large` (declared `Content-Length` or streamed bytes) |
| Header count | `maxRequestHeaderCount` | 100 | 431 `too_many_headers` |
| Header bytes | `maxRequestHeaderBytes` | 16 KiB (16 384) | 431 `headers_too_large` |
| Header-read timeout | `headerReadTimeoutMs` | 10 000 ms (10 s) | 408 `header_timeout` |
| Idle-connection timeout | `idleConnectionTimeoutMs` | 60 000 ms (60 s) | 408 `idle_timeout` |

Header bytes are counted as name + value + 4 framing bytes (`: ` and CRLF) per header; the request line is not counted.
The default body budget is above the 256 KiB authenticated upload the edge suite exercises.

### Log rotation (`DEFAULT_LOG_ROTATION`)

| Setting | Default |
|---|---|
| `maxBytes` | 5 MiB (5 242 880) per file |
| `keep` | 5 files in total: live `file` plus `file.1` .. `file.4` |

`RotatingLog` rotates before a write that would cross `maxBytes`; a single record larger than the cap is written whole
and the next write rotates, so lines are never split. `keep: 1` replaces the live file with no backup.

## Hooks left for `edge.ts` (not edited here)

An edge can adopt the guard without changing its shape:

```ts
import { createEdgeGuard } from "./limits.ts";

const guard = createEdgeGuard(); // or createEdgeGuard({ maxRequestBodyBytes: ... })
guard.applyToServer(server);     // server.headersTimeout, server.keepAliveTimeout
server.on("connection", (socket) => guard.watchConnection(socket)); // idle-connection timer, destroyed on silence

// per request, before authentication:
const headerError = guard.checkHeaders(request.rawHeaders) ?? guard.checkDeclaredBody(request.headers);
if (headerError) { /* send guard.response(headerError) (413/431/408) and request.resume() */ }

// per request, streaming:
const headerTimer = guard.headerTimer(() => request.destroy()); // cancel when the head is complete
request.pipe(guard.bodyLimiter()).pipe(upstream);               // emits EdgeLimitError("body_too_large") -> 413
```

`edge.ts` still sets only `server.headersTimeout = 10_000`; the body-size, header-count and header-byte guards are not
yet enforced on the live edge path, and the 60 s idle-connection timer is not attached there yet. That wiring is the one
remaining step and belongs to the edge owner.

## Noise-neighbour proof (fake provider)

`FakeSandboxProvider.saturate(name)` drives one sandbox's five usage counters to its declared limits, like a greedy
tenant. With two identities ensured:

- the saturated identity's next `connect`, `useBandwidth` and `useResources` calls throw `SandboxLimitError` with
  `code` `connections_exhausted` / `bandwidth_exhausted` / `cpu_exhausted` / `memory_exhausted` / `disk_exhausted`,
  `resource`, `limit` and `demand` set, instead of crashing the process;
- the other identity's usage stays at zero, its full allowance still works, `provider.health` reports
  `{ state: "running", ok: true, saturated: false }`, and its real `createHealthServer` `/healthz` answers `200 ok\n`;
- a `Reconciler` pass reports the neighbour `running` with zero failures while the other sandbox is saturated;
- the saturated identity's own gateway process is still `running` (`/healthz` 200): saturation is a limit, not a crash.

## Test command and results

```powershell
$env:PATH = "C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;" + $env:PATH

# New GW-702 tests (3 files, 34 tests).
npx vitest run companion/test/gateway/limits.test.ts companion/test/gateway/log-rotate.test.ts companion/test/gateway/isolation.test.ts --reporter=dot

# Whole gateway suite.
npx vitest run companion/test/gateway --reporter=dot
```

| Check | Result |
|---|---|
| New GW-702 tests | 3 files passed, **34 passed** (limits 18, log-rotate 8, isolation 8) |
| `vitest run companion/test/gateway` | **307 passed, 5 skipped** (312), 22 files passed, 2 skipped, 1 suite (`host-agent.test.ts`) fails only its `afterAll` `git status --porcelain` ownership check in this sandboxed shell |
| Same run with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=D:/proj/mausbot-server` (env only; no git config written) | **307 passed, 5 skipped**, 23 files passed, 2 skipped, 0 failed |
| `npx tsc -p tsconfig.companion.build.json --noEmit` | clean (0 errors) |
| `npx oxlint --deny-warnings companion/src/gateway companion/test/gateway` | clean |

Counts at the start of this change were 264 passed / 5 skipped; 34 new tests were added (+9 more come from a concurrent
`observability.test.ts` owned by another slice, present in the working tree during the full-suite run).

## What this does not prove

- **No real VM boot in this change.** This host has no KVM and the task forbids booting microsandboxes; the `msb` flags
  are asserted on argv only (`-c`, `-m`, `--root-disk`, `--max-tcp-connections`, `--net-egress-bandwidth`,
  `--net-ingress-bandwidth`). A live run that checks `msb inspect` reports the limits and that a throttled sandbox does
  not starve a neighbour is still open under the `OMB_SANDBOX_INTEGRATION=1` path.
- **`edge.ts` is not wired yet** (deliberately, another slice owns it). Until it calls `createEdgeGuard`, the browser
  path still has no body-size, header-count or header-byte guard and no idle-connection timer.
- **Host-level oversubscription** (many sandboxes together) is not modelled: the fake provider enforces per-sandbox
  accounting; kernel CPU/memory contention between concurrent VMs is GW-702's live-load item.
- **Log rotation is not wired into reconcile/health yet**; the module is ready for them to construct with
  `DEFAULT_LOG_ROTATION`.