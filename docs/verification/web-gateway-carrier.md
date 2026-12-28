# Web gateway WebRTC carrier upgrade and fallback (GW-502): verification record

**Status: PASSED — fake carrier, fake session and fake timers on 2026-12-28.** No native WebRTC module, no real
network and no VM are involved: every phase, failure and reconnect below is driven by an injected `CarrierProvider`
and an in-memory session.

## What was built

| File | Role |
|---|---|
| `companion/src/gateway/main.ts` | `carrierUpgrade(config, log, options)` builds the runtime carrier hook; returns `undefined` when `config.carrier` is off, so the pure WebSocket path never loads a WebRTC implementation; the hook calls `upgradePhoneToWebRtc` with `onPhase` → report and `onError` → `carrier_attempt_failed` |
| `companion/src/gateway/runtime.ts` | `RuntimeOptions.carrier` (`CarrierStart`) starts the carrier once a session opens; `#carrierPhase` applies a phase only while that session is still current, so a stale carrier cannot overwrite the next session's status; a hook that throws leaves the session on the WebSocket |
| `companion/src/e2e/webrtc-carrier.ts` | phone-side lifecycle: a `session.closed` handler stops the attempt timer, clears channel handlers, closes the channel and peer, and drops buffered records; no `onPhase` is reported after the session ends; an unexpected DataChannel drop still reports `session.transportClosed(1006, activeTransport)` |
| `companion/test/gateway/carrier.test.ts` | 9 unit tests with a fake `CarrierProvider`, fake `CarrierChannel`/`CarrierPeer`, in-memory session and manual clock |

## Requirement → test → evidence

| GW-502 requirement | Test in `companion/test/gateway/carrier.test.ts` | Evidence |
|---|---|---|
| Carrier off never upgrades | `never loads or negotiates a carrier when the bundle has carrier off` | with `config.carrier=false` the loader is never called (0 loads, 0 peers), no signal or rebind is sent on the session, carrier stays `ws` across a reconnect |
| Carrier on reaches `dc` and surfaces every phase | `reaches dc from an open session and surfaces every carrier phase` | status carrier trail is exactly `ws → negotiating → switching → dc`; one `webrtc.offer`, one `webrtc.switch`, one rebind onto the DataChannel; state stays `open`; carrier timer count 0 at `dc` |
| Negotiation failure stays on WS and open | `keeps the session open on the WebSocket when no WebRTC implementation loads`, `treats a computer reject as failed and stays open on the WebSocket`, `fails an unanswered negotiation on its own timer without closing the session` | `onPhase` trail ends `failed`; `runtime.state` stays `open`; session `close()` never called; no rebind; peer/channel released; only `carrier_attempt_failed` is logged (error text not logged); timer count 0 |
| DataChannel drop reuses 1006 reconnect, no fake online | `reuses the 1006 reconnect path after a DataChannel drop and cleans up the old carrier first` | drop ends the session with code `1006`; runtime goes to `backoff` (never `open` after the drop), carrier resets to `ws`, `attempt=1`; old peer and channel are closed before the retry timer; the next session dials a fresh carrier (`reconnects=1`) |
| Repeated reconnects keep one active carrier, no leaks | `keeps exactly one live carrier and no stray timers across repeated reconnects` | 5 dc → drop → backoff → reconnect cycles: `provider.peers === cycle+1`, live peers `1` while `dc` and `0` while `backoff`, fake-timer count `0` after each `dc` and drop, one rebind and one `webrtc.switch` per session |
| Stale carrier cannot overwrite the next session | `ignores carrier phases reported by a session that is no longer current` | an old session's late `dc` report is ignored; status stays `negotiating` for the new session |
| Sync carrier failure does not break the session | `keeps the session open when the carrier hook throws synchronously` | session opens with carrier `ws` |

## Commands and results (2026-12-28)

```powershell
$env:PATH = "C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;" + $env:PATH

# new GW-502 tests
npx vitest run companion/test/gateway/carrier.test.ts --reporter=verbose
# → 1 file, 9 passed

# full gateway suite: baseline 307 passed | 5 skipped, now 307 + 9 = 316
npx vitest run companion/test/gateway --reporter=dot
# → 316 passed | 5 skipped (26 files)
#   host-agent.test.ts reports a suite-level `git status` failure: "detected dubious ownership" in this
#   sandbox; the same failure is present at baseline and no test count changed

# WebRTC e2e baseline unchanged
npx vitest run companion/test/e2e/webrtc.test.ts --reporter=dot
# → 1 file, 5 passed

# typecheck
npx tsc -p tsconfig.companion.build.json --noEmit
# → exit 0, zero errors

# lint on the changed files
npx oxlint --deny-warnings companion/src/e2e/webrtc-carrier.ts companion/src/gateway/runtime.ts \
  companion/src/gateway/main.ts companion/test/gateway/carrier.test.ts
# → exit 0, zero warnings
```

## Not claimed

- No real `node-datachannel`/`werift` run, no real network, no VM: the carrier and session are fakes and time is
  driven by a manual clock plus fake `setTimeout`/`clearTimeout`.
- No live gateway process was started; the `carrierUpgrade` hook and `GatewayRuntime` composition are what the tests
  exercise.
- `companion/src/gateway/reconcile.ts` was not touched and needs no hook for this change.
