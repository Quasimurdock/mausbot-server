# Web gateway supply-chain pinning and rolling upgrade/rollback (GW-703): verification record

**Status: done for the unit/fake-provider layer.** The lock, the rolling rollout, the rollback path, the circuit
breaker and the revoked-identity guard are implemented and covered by tests with `FakeSandboxProvider` and an injected
clock. A real image build, a real `msb` upgrade/rollback drill and a live post-start health gate were **not** run here:
this host has no KVM and no Docker daemon, and the task forbids building or booting VMs. Those checks remain blocked
on a Linux/KVM + Docker host.

## What was built

| File | Role |
|---|---|
| `deploy/gateway/versions.json` | Supply-chain lock: `msb` 0.8.7, `node-datachannel` 0.33.7, gateway repository and pinned digest, previous good digest for rollback |
| `companion/src/gateway/upgrade.ts` | `loadVersionLock`/`parseVersionLock`, digest-pinning guards (`isPinnedImage`, `assertPinnedImage`, `pinnedImage`, `gatewayImage`), `RollingUpgrade` (canary-then-sequential rollout, health gate, rollback, circuit breaker, revoked-identity skip) |
| `companion/src/gateway/reconcile.ts` | Additive `Reconciler.replaceSandbox(identityId, spec)`: stop + remove the old sandbox, point desired state at the new spec, reconcile it; shares the existing per-identity lock with `reconcile()` |
| `companion/test/gateway/upgrade.test.ts` | 11 tests covering pinning, rollout order, serialization, failed canary, post-start rollback, circuit breaker and revoked identities |
| `docs/verification/web-gateway-upgrade.md` | This record and the rollback runbook |

No changes were made to `companion/src/gateway/main.ts`, `companion/src/gateway/runtime.ts` or
`companion/src/e2e/webrtc-carrier.ts` (owned by a concurrent task).

## Supply-chain lock

`deploy/gateway/versions.json` is the single source of truth the code reads:

| Field | Value | Source |
|---|---|---|
| `msbVersion` | `0.8.7` | GW-003 probe / GW-401 image build |
| `nodeDatachannelVersion` | `0.33.7` | B-route prototype pin (optional carrier; not in the gateway image) |
| `gateway.repository` | `omb-gateway` | GW-401 image name |
| `gateway.digest` | `sha256:82596a62bb6def70ba62d80aa5ce783b029507d066689f22e75fef8c377efaab` | GW-401 verified image, `omb-gateway:0.1.0` |
| `gateway.previousGoodDigest` | same digest at lock creation | No newer verified image exists yet; after the first successful rollout the lock is updated to the new digest and this field keeps the prior one |

Rules enforced by `upgrade.ts`:

- `gatewayImage(lock.gateway)` returns `omb-gateway@sha256:<64 lowercase hex>`, never `omb-gateway:0.1.0` or
  `omb-gateway:latest`.
- `assertPinnedImage` refuses any image without an `@sha256:<64 hex>` suffix; `RollingUpgrade.rollout` validates the
  target before touching the provider.
- `loadVersionLock()` reads `deploy/gateway/versions.json` by default (or `OMB_GATEWAY_VERSIONS_FILE` / an injected
  path for tests) and rejects malformed digests or mutable version strings.
- `gatewayImage(lock.gateway, lock.gateway.previousGoodDigest)` is the rollback target recorded in the lock.

## Rolling upgrade, rollback and breaker

- **Order.** The first eligible identity in the request is the canary; the rest follow one at a time. Each rebuild
  runs `inspect -> stop -> remove -> inspect -> ensure(new spec)` through `Reconciler.replaceSandbox`, which shares
  the reconciler's per-identity promise chain. A concurrent reconcile pass queues behind the rebuild instead of
  creating a second sandbox.
- **Health gate.** After the new sandbox starts, `RollingUpgrade` checks that it is `running` with an edge port
  (`inspect` by default, or an injected `health(identityId, spec)` gate).
- **Failed canary.** A failed canary aborts the rollout; it is rebuilt on its previous spec and verified healthy, and
  no other identity is touched.
- **Post-start failure and rollback.** A new version that fails its health gate is removed and replaced with the
  identity's previous spec (previous image digest, same egress/edge/limits). Desired state is pointed back at the
  previous spec, so the reconcile loop keeps the old version running instead of re-promoting the bad one.
- **Circuit breaker.** Consecutive failures are persisted per target image in `gateway-upgrade.json` (under
  `DATA_DIR`, mode 0600, atomic write, no secrets). After a failure the next attempt waits with the existing
  exponential backoff (1 s, 2 s, 4 s, ... capped); after `maxConsecutiveFailures` (default 3) the image is marked
  `held`. Later rollout calls for that image return `held` without any provider call, and the held state survives a
  controller restart. `reset(image)` clears it deliberately; a fixed build has a different digest and starts fresh.
- **Revoked wins.** An identity with `desired === "revoked"` is skipped before any provider call. `replaceSandbox`
  re-checks the desired state inside the per-identity lock immediately before `requestRunning`, so a revocation that
  lands while the old sandbox is being stopped/removed is not overwritten. A revocation during a rollout leaves the
  identity revoked and its old spec un-upgraded; reconcile later removes its sandbox and never ensures it again.
- **State.** `RollingUpgrade.snapshot()` reports `currentImage`, `previousGoodImage` and per-image failure rows;
  `currentImage` changes only after a full rollout passes.

## Rollback runbook

1. **Identify the bad and good images.** Read `gateway.digest` and `gateway.previousGoodDigest` from
   `deploy/gateway/versions.json`; the runtime state file (`<DATA_DIR>/gateway-upgrade.json`) records the last
   promoted image in `currentImage` and its fallback in `previousGoodImage`.
2. **If the rollout is held, leave it held.** `RollingUpgrade.isHeld(badImage)` is true and further calls make no
   provider calls. Do not call `reset(badImage)` to retry the same digest. A rebuilt image has a new digest and does
   not inherit the held state.
3. **Rebuild a known-good image.** `gatewayImage(lock.gateway, lock.gateway.previousGoodDigest)` is the pinned
   reference for the previous good image. Build/load it on the host if it is not already cached; never use a mutable
   tag.
4. **Roll back the affected identities.** Call
   `RollingUpgrade.rollout({ image: previousGoodImage, identities: affected })`; it uses the same
   canary-then-sequential path, health gate and per-identity lock. For one identity directly, call
   `reconciler.replaceSandbox(identityId, { ...record.spec, image: previousGoodImage })` and verify its health.
   Revoked identities are skipped and stay revoked.
5. **Verify.** Run `reconciler.reconcileOnce()`; every affected record is `desired: "running"` with
   `spec.image === previousGoodImage`, its sandbox `inspect` is `running` with a published edge port (and
   `provider.health(name).ok` is true), and revoked identities still have no sandbox. Confirm no second sandbox
   exists for any identity.
6. **Update the lock.** Set `gateway.previousGoodDigest` to the good digest and `gateway.digest` to the next candidate
   only after the rollout succeeds. Keep the old digest available for at least one release.
7. **Record evidence.** Append the rollback commands, counts and observations here.

## Test command and results

```powershell
$env:PATH = "C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;" + $env:PATH

# New GW-703 tests.
npx vitest run companion/test/gateway/upgrade.test.ts --reporter=dot

# Whole gateway suite (git safe.directory is passed by env only; no git config is written).
$env:GIT_CONFIG_COUNT='1'; $env:GIT_CONFIG_KEY_0='safe.directory'; $env:GIT_CONFIG_VALUE_0='D:/proj/mausbot-server'
npx vitest run companion/test/gateway --reporter=dot

# Typecheck and lint.
npx tsc -p tsconfig.companion.build.json --noEmit
npx oxlint --deny-warnings companion/src/gateway/upgrade.ts companion/src/gateway/reconcile.ts companion/test/gateway/upgrade.test.ts
```

| Check | Result |
|---|---|
| Baseline before this change | 307 passed, 5 skipped (312), 23 files passed + 2 skipped |
| `vitest run companion/test/gateway/upgrade.test.ts` | 1 file passed, **11 passed** |
| `vitest run companion/test/gateway` (with env-only git safe.directory) | **327 passed, 5 skipped** (332), 25 files passed + 2 skipped (27); includes 11 new GW-703 tests and 9 tests from a concurrent carrier suite present in the working tree |
| `npx tsc -p tsconfig.companion.build.json --noEmit` | clean (0 errors) |
| `npx oxlint --deny-warnings` on changed files | clean |

The tests cover: lock values and malformed locks; mutable-tag refusal with no provider calls; canary-then-sequential
order with stop/remove/ensure call sequences; a concurrent reconcile pass queued behind an upgrade (one `ensure`, one
sandbox); failed canary abort with the rest untouched; post-start health failure rolled back to the previous digest;
backoff then held after 3 failures with a bounded `ensure` count and persisted held state; revoked identity skipped
even as canary; revocation during a canary health gate; and a revocation landing while the old sandbox is being
removed.

## What this does not prove

- **No real OCI build or VM boot in this change.** `docker build`, `deploy/gateway/build-image.mjs`, loading two
  different image digests with `msb 0.8.7`, stopping/starting real sandboxes during a rollout, and observing a real
  gateway `/healthz` gate are all unverified here (no KVM / Docker daemon on this host; task forbids building and
  booting). They are blocked on a Linux/KVM + Docker host.
- **No live rolling drill.** All rollout/rollback/breaker evidence comes from `FakeSandboxProvider` and a fake clock.
- **`node-datachannel` is a recorded pin, not in the gateway image.** GW-401's image closure excludes optional WebRTC
  carriers; Linux x64 prebuilt/ABI verification for `0.33.7` remains with the WebRTC enablement task.
- **No controller wiring.** This module is not started by `main.ts`/`runtime.ts` (owned by another slice); an operator
  or controller entry point must construct `RollingUpgrade` and call `rollout`.
