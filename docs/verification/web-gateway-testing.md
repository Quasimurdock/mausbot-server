# Web gateway tests: what runs where (GW-004)

The gateway has three layers of test, and the boundaries between them are deliberate: a laptop with no KVM must be
able to run everything that does not need a sandbox, and CI must be able to prove the sandbox part on Linux without
the default suite ever trying to start a VM.

| Layer | Needs | Enabled by | Files |
|---|---|---|---|
| Unit — config, state machine, metrics, health, desired state and reconcile (GW-405), SQLite state store (GW-601), browser auth (GW-203), host-side provision/revoke/rotate (GW-304/305), mTLS host agent over the Fake provider (GW-602, needs `openssl` for throwaway test certs) | Node 24 only | always | `companion/test/gateway/config.test.ts`, `runtime.test.ts`, `health.test.ts`, `reconcile.test.ts`, `state-db.test.ts`, `host-agent.test.ts`, `backup.test.ts` (GW-605), `lease.test.ts` (GW-603, Fake clock), `inject.test.ts` (GW-402, fake msb runner), `browser-auth.test.ts`, `provision.test.ts`, `revoke.test.ts` |
| Integration — a real E2E session to a real host process, the loopback origin bridge (GW-201/202) and the authenticated edge proxy (GW-204/205) | Node 24 only (no KVM) | always | `companion/test/gateway/interop.test.ts`, `bridge.test.ts`, `edge.test.ts`, `browser-channel.test.ts` (GW-206), `security.test.ts` (GW-701; two opt-in real-msb cases) |
| Sandbox — a real microsandbox runtime (Windows WHP or Linux + KVM) | `msb` installed and its host setup ready | `OMB_SANDBOX_INTEGRATION=1` | `companion/test/gateway/sandbox/*.test.ts` (`reconcile.live.test.ts`, GW-405; `inject.live.test.ts`, GW-402, needs the GW-401 image `omb-gateway:0.1.0`) |

The default `pnpm test` runs the first two. Nothing in the default suite imports a microsandbox SDK: the provider
abstraction (GW-403) is what the orchestrator depends on, and its fake is what the unit tests drive.

## Commands

```sh
# the gateway's own tests
node node_modules/vitest/vitest.mjs run companion/test/gateway

# typecheck the gateway sources the way the companion build does
node node_modules/typescript/bin/tsc -p tsconfig.companion.build.json --noEmit

# lint the new files
node node_modules/oxlint/bin/oxlint --deny-warnings companion/src/gateway companion/test/gateway

# the whole E2E regression the plan counts (163 tests before the gateway existed)
node node_modules/vitest/vitest.mjs run companion/test/e2e

# sandbox layer, where the microsandbox runtime is ready (Windows WHP or Linux + KVM).
# Where `msb` is not on PATH, point OMB_MSB_PATH at it (Windows: C:/Users/<you>/.msb/bin/msb.exe).
# Images must be fully qualified and already cached: a short name makes msb wait on Docker Hub.
OMB_SANDBOX_INTEGRATION=1 OMB_MSB_PATH=C:/Users/<you>/.msb/bin/msb.exe node node_modules/vitest/vitest.mjs run companion/test/gateway/sandbox
```

## Fixtures and credentials

- The host side is `companion/src/e2e/interop-server.ts`, started by the test in a child process with `--port 0`. It
  prints one JSON line with its URLs, transport public key and the **vector** device token.
- The gateway's psk in these tests is derived from that vector token (`psk(credentialHash(token), keyId(T.pub))`).
  It is a test credential from `companion/src/e2e/vectors/v1.json`, not a real device token, and it never leaves the
  process.
- No test reads or writes a real OpenMausBot data directory, `devices.json`, or a bundled bundle file. The sandbox
  layer may only point at a throwaway fixture host.
- Every fixture the test starts is killed in `afterEach`/`afterAll` (`SIGTERM`); the interop server exits on its own
  when its stdin closes (`--exit-with-stdin`).

## What a failure means

- A unit failure is a logic or contract bug: reproduce with the single file, no environment needed.
- An integration failure means the gateway and this repository's own E2E implementation disagree: check
  `companion/src/e2e/README.md` §5–§8 before touching the gateway.
- A sandbox failure may be the environment. Before changing code, check `msb doctor` (Windows WHP or Linux /dev/kvm),
  that the pinned
  SDK version matches the lock file, and that the probe conditions in
  `docs/verification/microsandbox-probe.md` still hold.

## Not covered here

`docs/verification/web-gateway-mvp.md` (GW-406) is the end-to-end acceptance: two identities, two sandboxes, one
revoked, one restarted. Nothing in this file substitutes for it, and no run of these tests proves a production
deployment.
