# Host-side epoch fencing (GW-604): **PASSED**

**Status: PASSED (host-side fencing layer).** A web gateway's `DeviceRecord` on the host requires a control-plane
signed epoch in `payload1.gw` that is strictly above a persisted high-water mark. Accepting a higher epoch closes
that device's existing live session(s) before message 2 is sent; old, equal, forged and rolled-back epochs close
4001; the mark survives a host restart; old clients and ordinary devices without `gw` behave exactly as before. Two
fake gateways across a simulated partition leave only the newer epoch active.

This closes the host side of ADR threat #6. Cross-host failover (lease acquisition, GW-602/GW-603) stays disabled
until the control plane mints `gw` declarations and the gateway dialer carries them.

## Environment

| Item | Value |
|---|---|
| Date | 2026-12-28 |
| Host | Windows 10 (sandbox user `CodexSandboxOffline`), Asia/Shanghai |
| Node | v24.22.1 (`C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin`) |
| Test runner | vitest 4.1.11 (`npx vitest ...`) |
| Repository | `D:\proj\mausbot-server` |
| Isolation | `server/testing/setup.ts` gives every test file a throwaway home; `OMB_COMPANION_DIR` points into it, so `DATA_DIR` / `devices.json` never touches real companion data. Control-plane Ed25519 keys are generated in-test (`randomBytes(32)`); the V10 vector key is the pinned public test seed. |
| Files | new: `companion/src/e2e/fencing.ts`, `companion/test/e2e/fencing.test.ts`, this file. Changed: `companion/src/e2e/{noise,session,phone,registry,gen-vectors}.ts`, `companion/src/e2e/vectors/v1.{json,sha256}`, `companion/src/devices.ts`, `companion/test/e2e/vectors.test.ts`, `companion/src/e2e/README.md`, `docs/adr/web-gateway-microsandbox.md` |

Note: the task named `src/registry.ts`; that file does not exist. The host device registry is
`companion/src/devices.ts` (`DeviceRegistry`, `DeviceRecord`), and E2E session admission lives in
`companion/src/e2e/registry.ts` (`E2ERegistry`, `E2EDevices`); both were changed. No registry tests live under `src/`
(the only `page-registry` there is the UI page list), so the registry suites run from `companion/test/`.

## Commands

```powershell
$env:PATH = "C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;" + $env:PATH

npx vitest run companion/test/e2e/fencing.test.ts --reporter=verbose
npx vitest run companion/test/e2e/vectors.test.ts --reporter=verbose
npx vitest run companion/test/e2e --reporter=dot
npx vitest run companion/test/e2e/webrtc.test.ts --reporter=dot
npx vitest run companion/test/devices.test.ts companion/test/devices-platform.test.ts companion/test/e2e/registry.test.ts companion/test/gateway/provision.test.ts companion/test/gateway/revoke.test.ts --reporter=dot
npx vitest run companion/test/gateway --reporter=dot
node --experimental-strip-types companion/src/e2e/gen-vectors.ts --check
npx tsc -p tsconfig.companion.build.json --noEmit
npx tsc -p tsconfig.server.json --noEmit
npx oxlint --deny-warnings companion/src/e2e/fencing.ts companion/src/e2e/noise.ts companion/src/e2e/session.ts companion/src/e2e/phone.ts companion/src/e2e/registry.ts companion/src/e2e/gen-vectors.ts companion/src/devices.ts companion/test/e2e/fencing.test.ts companion/test/e2e/vectors.test.ts
```

`companion/test/gateway/host-agent.test.ts` runs `git status --porcelain`. In this sandbox the test process is a
different OS user from the repo owner, so `git` refuses with "detected dubious ownership" unless `safe.directory` is
passed through the environment (read-only; no repo or git config is changed):

```powershell
$env:GIT_CONFIG_COUNT = "1"; $env:GIT_CONFIG_KEY_0 = "safe.directory"; $env:GIT_CONFIG_VALUE_0 = "D:/proj/mausbot-server"
```

## Required acceptance cases

All in `companion/test/e2e/fencing.test.ts`, `describe("GW-604 host-side epoch fencing")`. Host and gateway run real
Noise handshakes (`E2ESession.phone` ↔ `E2ERegistry.accept`) over an in-memory `RecordTransport` (`Wire`), against a
real `DeviceRegistry` persisted in the throwaway `DATA_DIR`, with Ed25519 keys generated per run.

| # | Required case | Exact test name | What is asserted |
|---|---|---|---|
| 1 | Old-client compatibility (no `gw` → unchanged) | `GW-604 host-side epoch fencing > old-client compatibility: a client with no gw field connects unchanged` | An unflagged device dialing with no `gw` opens (`state === "open"`), appears in `e2e.routes()`, gets `e2eAt` and `lastPlatform`, and `record.gateway` stays `undefined`. An unflagged device reporting `app: "web-gateway/0.1.0"` with a stray `gw` is still admitted and unflagged: the flag is host-side, `payload1.app` is display only. |
| 2 | Low epoch rejected | `GW-604 host-side epoch fencing > rejects a lower epoch than the persisted high-water mark` | After epoch 2 is accepted, a signed epoch 1 closes 4001 (`SessionClosed(4001)`), the high-water mark stays 2, and the live session and route stay open. |
| 3 | Same epoch rejected | `GW-604 host-side epoch fencing > rejects the same epoch as the persisted high-water mark` | Replaying the accepted epoch 1 declaration closes 4001, the high-water mark stays 1, and the live session stays open. |
| 4 | High epoch accepted AND old session closed | `GW-604 host-side epoch fencing > accepts a higher epoch, closes the existing live session first and opens the new one` | Epoch 2 opens; epoch 1's session closes 1000; the trace log shows `first:host:close:1000` before `second:host:send` (close first, then message 2); high-water mark is 2; one route remains. |
| 5 | Host restart preserves high-water mark | `GW-604 host-side epoch fencing > keeps the persisted high-water mark across a host restart` | After epoch 3 is accepted, a fresh `DeviceRegistry()` over the same `DATA_DIR` reloads `{ sandboxId, highWaterEpoch: 3 }`; a fresh host (`E2ERegistry`) rejects epochs 2 and 3 (4001) and accepts epoch 4; the mark becomes 4. |
| 6 | Two fake gateways, simulated partition/reconnect, one stays active | `GW-604 host-side epoch fencing > two fake gateways: after a simulated partition only the newer epoch stays active` | Gateway A (epoch 1) opens, its link is partitioned, and A reconnecting with stale epoch 1 is refused while A's old session is still live. Gateway B (epoch 2) opens and A's old session closes 1000 (trace: `a1:host:close:1000` before `b:host:send`). After the partition heals, epochs 1 and 2 both close 4001, B stays open with the only route, and the high-water mark is 2. |
| Extra | Forgeries and fail-closed | `GW-604 host-side epoch fencing > rejects a web gateway with no gw, a forged signature, a wrong key, device, sandbox or epoch` | A flagged gateway with no `gw`, signed by another control-plane key, for another device id or sandbox id, or with a signature replayed over a bumped epoch all close 4001 with the mark unchanged. `setGatewayFencing(null)` refuses a valid declaration (fail closed); restoring the key admits epoch 2. |

## Wire vectors

`companion/src/e2e/vectors/v1.json`, pinned by `v1.sha256`
(`9638a93783b83b9fbbc89eb79e137a4e035200a9e6ed397b845e3549583c5a66`); `gen-vectors.ts --check` prints
"vectors are current".

- V6 `handshake` must-fail cases, all closing 4001: `payload1_gw_not_object`, `payload1_gw_zero_epoch`,
  `payload1_gw_fractional_epoch`, `payload1_gw_short_signature`. Existing V6 cases are unchanged, including
  `payload1` cases without `gw`.
- V10 `gateway epoch fencing` (in `companion/test/e2e/vectors.test.ts`, `describe("V10 gateway epoch fencing")`):
  - `builds the exact signed context, payload1 and signature from the pinned inputs` — pins the `omb-gw-fence.v1`
    context, message bytes, Ed25519 key, declaration, `payload1` JSON/hex with `gw`, and the parsed form.
  - `carries the declaration through the handshake` — `payload1.gw` survives `phoneHello` / `computerAccept`.
  - `verify: 'valid'`, `verify: 'valid_second_trusted_key'`, `verify: 'wrong_device'`, `verify: 'wrong_sandbox'`,
    `verify: 'wrong_key'`, `verify: 'tampered_epoch'`, `verify: 'tampered_signature'`, `verify: 'missing'`.

## Results

| Check | Result |
|---|---|
| `companion/test/e2e/fencing.test.ts` | **7 passed** (7 tests) |
| `companion/test/e2e/vectors.test.ts` | **131 passed** (14 new: 4 V6 `payload1_gw_*` cases + 10 V10 cases) |
| `companion/test/e2e` (whole suite) | **239 passed, 1 skipped** (240 tests; 20 files passed, 1 skipped; 82.7 s). Baseline before GW-604: 218 passed, 1 skipped → **+21** = 7 fencing + 10 V10 + 4 V6 |
| `companion/test/e2e/webrtc.test.ts` | **5 passed** — regression count unchanged (5 before, 5 after) |
| `devices` / `devices-platform` / `e2e/registry` / `gateway/provision` / `gateway/revoke` | **81 passed, 1 skipped** (82 tests, 5 files) |
| `companion/test/gateway` (whole suite) | **307 passed, 5 skipped** (312 tests; 23 files passed, 2 skipped, with the `safe.directory` env above). The task's pre-GW-604 baseline was 264 passed / 5 skipped; the delta is other gateway tasks' in-progress tests present in this shared worktree (`isolation`, `limits`, `log-rotate`, `observability`), not GW-604. `host-agent.test.ts` alone: 25 passed. |
| `gen-vectors.ts --check` | vectors are current |
| `tsc -p tsconfig.companion.build.json --noEmit` | **0 errors** |
| `tsc -p tsconfig.server.json --noEmit` | 4 errors, all pre-existing in unmodified GW-603/GW-701 test files (`companion/test/gateway/lease.test.ts` ×2, `companion/test/gateway/security.test.ts` ×2); none in GW-604 files |
| `oxlint --deny-warnings` on the 9 changed TS files | **clean** (exit 0) |

## Not done here (hooks for the owning tasks)

- `companion/src/index.ts:147` constructs `E2ERegistry(devices, {})`; the sidecar must call
  `e2e.setGatewayFencing({ trustedKeys })` from the operator's trusted control-plane key setting. With no key, a
  gateway-flagged device is refused (fail closed), so nothing changes for existing installs.
- Flagging a device and binding its sandbox (`DeviceRegistry.bindGateway(deviceId, sandboxId)`) belongs to the
  gateway provisioning path (GW-303/304, `companion/src/gateway/provision.ts`), which is out of GW-604's scope.
- The gateway dialer accepts the declaration through `DialOptions.gw` → `PhoneSessionOptions.gw` →
  `encodePayload1`, but `companion/src/gateway/*` (config, runtime, dial) does not yet carry or mint `gw`; that is
  the GW-602/GW-603 control-plane/lease side.
- `payload1.gw` uses an Ed25519 signature over a length-prefixed binary context rather than JSON canonicalisation,
  so no JSON key-order or number-formatting ambiguity exists; the encoding is pinned by V10.
