# Web gateway single-host reconcile (GW-405): verification record

**Status: done — unit tests and a live run on the real microsandbox runtime on this host passed on 2026-12-25.**
GW-406 (the M2 end-to-end acceptance) is **not** satisfied by this record; see "What this does not prove" below.

## What was built

| File | Role |
|---|---|
| `companion/src/gateway/reconcile.ts` | `DesiredStateStore` (persisted wish, generation, non-secret spec), `Reconciler` (per-identity pass, per-identity lock, loop, exponential backoff) |
| `companion/src/gateway/sandbox.ts` | `FakeSandboxProvider.clearFailures()` so a test can prove the retry after a backoff succeeds |
| `companion/test/gateway/reconcile.test.ts` | 16 unit tests through the Fake provider and an injected clock |
| `companion/test/gateway/sandbox/reconcile.live.test.ts` | Opt-in (`OMB_SANDBOX_INTEGRATION=1`) live run against `msb` |

The desired state lives in `gateway-desired.json` under the companion data directory (or `OMB_COMPANION_DIR`). Each row
holds the identity, its desired state, a generation, the deterministic sandbox name and the spec needed to recreate
it. It holds **no secret**: the enrollment bundle is injected only after a sandbox exists (GW-402). A file that cannot
be read as desired state is refused instead of being replaced by an empty map, so a corrupt file cannot silently
orphan running VMs.

## What one pass does

| Desired | What `inspect` reports | Action |
|---|---|---|
| `running` | `running` with an edge endpoint | none (action `running`) |
| `running` | `running`, no edge port | remove the VM, count a failure, rebuild after the backoff wait |
| `running` | `starting` | none yet (action `starting`) |
| `running` | `missing` | `ensure` → action `created` |
| `running` | `stopped` (crashed or stopped from outside) | `ensure` starts it on the same disk → action `started` |
| `running` | `failed` | `ensure` removes and recreates → action `recreated` |
| `stopped` | `running` / `starting` | `stop` → action `stopped`; later passes only `inspect`, never `ensure` |
| `revoked` | anything | `remove` once → action `removed`; the row stays with `removed: true` and later passes do nothing |
| `running`, failing | — | `failures += 1`, `nextAttemptAt = now + min(cap, base × 2^(failures−1))` → action `failed`, then `backoff` until the wait is over |

Default backoff is 1 s, 2 s, 4 s … capped at 60 s; no jitter, so an operator can predict the next try. Any successful
pass resets the count. A wish that changes while a pass is waiting on the provider bumps the generation; when the pass
returns it sees the row is no longer the one it started with and records nothing (`superseded`). Passes for the same
identity are serialized by a promise chain; a second pass waits and then looks again instead of starting a VM.

## Unit tests (Fake provider, injected clock)

Command: `node node_modules/vitest/vitest.mjs run companion/test/gateway/reconcile.test.ts` → **16 passed**.

- store: persists wish/generation/spec and contains no `psk`/`token`/`secret`/`omb_`; repeat wish keeps generation, changed wish bumps it; corrupt JSON, unknown desired state and an invalid spec are refused; a spec for another identity, without an image or with a bad port is refused.
- backoff doubles from the base and stops at the cap.
- creates a missing sandbox once and leaves a healthy one alone (`inspect → ensure` then only `inspect`).
- crashed sandbox → `started` on the same name.
- create keeps failing → failures 1, 2, 3 with waits 1 s, 2 s, 4 s; passes inside a wait touch no provider; after the runtime recovers → `recreated`, failures reset to 0.
- restart fails → counted as a failure with `failed` state; after recovery → `recreated`.
- revoked identity is removed, the other identity keeps running, later passes and a fresh `Reconciler` over the same file only report `none` (no `ensure` after the `remove`).
- stopped identity is stopped once, a later pass only inspects it, and `desiredRunning` resumes it on generation 3.
- a VM that is up but never publishes its edge port is counted as a failure, removed on the next allowed attempt, and rebuilt after that.
- two overlapping `reconcileOnce` passes start exactly one sandbox (one `ensure`).
- a pass that started creating before a `revoke` returns `superseded`; the revoke removes what was created; final row `revoked/removed`, no sandbox left.
- a `running` row with no spec is a failure, not a crash, and touches no provider.
- the loop alone recovers a crashed sandbox (one create + one restart `ensure`, no manual `reconcile`).

## Live run (real `msb` on this host)

Host: Windows 10 Enterprise 19045, Windows Hypervisor Platform, `msb` 0.8.7, image
`docker.m.daocloud.io/library/node:24-alpine` (already cached). Node 24.22.1 for vitest.

```sh
OMB_SANDBOX_INTEGRATION=1 OMB_MSB_PATH=C:/Users/u3847/.msb/bin/msb.exe \
  node node_modules/vitest/vitest.mjs run companion/test/gateway/sandbox/reconcile.live.test.ts --reporter=verbose
```

Raw `[gw405]` output of the run (sandbox ids are random per run):

```text
[gw405] alice {"identityId":"live-alice-42940ef0","desired":"running","generation":1,"action":"created","state":"running","failures":0,"nextAttemptAt":null} raw=status=Running
[gw405] bob {"identityId":"live-bob-30d01384","desired":"running","generation":1,"action":"created","state":"running","failures":0,"nextAttemptAt":null} raw=status=Running
[gw405] recovery: 1071 ms after the kill raw=status=Running
[gw405] revoke alice {"identityId":"live-alice-42940ef0","desired":"revoked","generation":2,"action":"removed","state":"missing","failures":0,"nextAttemptAt":null} raw=missing
[gw405] idle passes after revoke: [{"event":"reconcile","identityId":"live-alice-42940ef0","generation":2,"desired":"revoked","action":"none","state":"missing","failures":0}, … 4 passes, all "none"]
[gw405] events=13 bytes=1823
Tests  1 passed (1)   Duration ~6.3–6.7 s
```

What the live run did, in order:

1. `desiredRunning` for alice and bob → two separate VMs created and running, each with its own loopback edge port (20000–29999 and 31000–40999); `msb inspect` says `Running`.
2. `msb stop omb-gw-<alice>` from outside the reconciler → `Stopped`. Then `startLoop(250)` and **no other call**: the loop saw `stopped`, started the same sandbox, and `inspect` reported `Running` again **1071 ms after the kill**; the recorded action was `started`. Bob's VM stayed running with its original port.
3. `revoke(alice)` → `removed`, `msb inspect` says `missing`, bob still `running`. Four more loop passes (200 ms interval, ~900 ms) each logged `action: "none"` for the revoked row; `msb inspect` for alice stayed `missing`.
4. The 13 logged events (1823 bytes) contain no `psk`, `token` or `omb_0`.
5. Cleanup: bob revoked in `finally`; `msb list --format json` returned `[]` — no sandbox left behind.

Observed during the run: no failure/backoff entry occurred on the live path (both identities created first try, restart
first try). Failure retry behaviour is covered by the Fake-provider tests above, not by the live run.

## What this does not prove

- **GW-406 is still open.** The M2 acceptance needs a browser to reach the origin through each identity's gateway: the
  edge proxy, browser authentication, loopback bridge and reconnect page (GW-201–206), the gateway OCI image
  (GW-401) and bundle injection (GW-402) are not built yet. The live run used the stock `node:24-alpine` image as a
  long-lived VM, not a gateway that serves a browser, and `gateway/reconcile.ts` is not yet wired to a controller
  process or CLI — the loop was driven in-process by the test.
- Nothing here is evidence of production readiness (GW-604/GW-605/GW-701 remain open).

## Suite results at this commit

| Check | Result |
|---|---|
| `vitest run companion/test/gateway` | 8 files passed, 1 skipped (the opt-in live file); 89 passed, 1 skipped |
| `vitest run companion` | 71 files passed, 2 skipped; 1137 passed, 5 skipped (was 1121 / 4 before GW-405) |
| `tsc -p tsconfig.companion.build.json --noEmit`, `tsc -b` | clean |
| `oxlint --deny-warnings companion/src/gateway companion/test/gateway` | clean |
