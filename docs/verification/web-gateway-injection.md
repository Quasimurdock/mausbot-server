# Web gateway enrollment injection (GW-402): verified on this host (msb 0.8.7, WHP)

**Status: PASSED at the unit layer and in a real `msb` sandbox running the GW-401 image (`omb-gateway:0.1.0`).**
The controller-side injector lives in `companion/src/gateway/inject.ts` (+ `inject-msb.ts`), the entry hardening in
`config.ts` / `main.ts`, and the provider seam in `microsandbox.ts`. Built on 2026-12-25, Windows 10 19045,
Node v24.22.1, vitest 4.1.11.

## How the bundle reaches the sandbox

`msb 0.8.7` has no "write this secret file into the guest" mechanism (`msb secret` is host-side storage with HTTP
placeholders), and `msb copy` lands a file owned `root:root 0644`. So the injector does, with no bundle content in
any argument:

| Step | Command (no secret in argv) |
|---|---|
| stage | host temp dir `mkdtemp` 0700, file written `0600`, deleted in `finally` |
| copy | `msb copy <host-temp>/bundle.json <sandbox>:/run/omb-gateway/config.json` |
| own | `msb exec -u 0 <sandbox> -- chown node:node /run/omb-gateway/config.json` |
| mode | `msb exec -u 0 <sandbox> -- chmod 0600 /run/omb-gateway/config.json` |
| start | `msb exec -d -u node -e OMB_GATEWAY_CONFIG_FILE=/run/omb-gateway/config.json <sandbox> -- node /app/companion/src/gateway/main.ts` |

The gateway entry then reads the file as uid 1000 (`readInjectedConfigFile`: regular file, owner is this uid, no
group/other bits), validates it, and unlinks it. If the file is missing or has wider permissions it exits 2 with a
stable `config_invalid` / `config_source` / `config_permissions` event naming only the field, never the value.

`MicrosandboxProvider.ensure()` accepts an optional `bundleProvider(identityId)` callback. It is never part of
`SandboxSpec`, so the desired state (`gateway-desired.json`, the SQLite store, logs) cannot contain the bundle. After
the VM is running the provider injects and starts the gateway; a failed injection stops the VM and reports `failed`.
Without the callback the provider behaves exactly as before.

## Live evidence (fake bundle, throwaway sandbox `gw402-live-…`, removed afterwards)

| Check | Observed |
|---|---|
| Run dir | `/run/omb-gateway` `700 node node` |
| Node in image | `v24.24.0` |
| Gateway process | pid 466, `uid=1000(node)`, argv `node /app/companion/src/gateway/main.ts` |
| Process environment | only `OMB_GATEWAY_CONFIG_FILE=/run/omb-gateway/config.json`, `NODE_ENV`, `NODE_OPTIONS`, `HOME`, … — no secret |
| Host-side `msb` argv | copy / chown / chmod / exec commands contain only paths and ports |
| File mode after inject | `600 1000 1000 node node` |
| `nobody` reading the file | `cat: can't open '/run/omb-gateway/config.json': Permission denied` |
| Config file after the gateway read it | absent (unlinked) |
| `/healthz` | `200 "ok"` |
| `/readyz` | `503 {"state":"backoff","carrier":"ws","attempt":1,"retryable":true}` (fake host, as expected) |
| Edge without auth config | `503` reconnect page (fail closed) |
| Gateway log (3467 bytes) scanned for psk/token/remoteStatic in base64url, base64 and hex | 0 hits |
| `msb stop` → `msb start` | sandbox Running, config file absent, `msb jobs` 0, `/healthz` not reachable |
| Controller injects again and starts | `/healthz` `200 "ok"` again |
| Image contents | 77 files: 9 gateway modules, 9 e2e modules, `jose@6.2.10`, `package.json`; no `inject*.ts`, no `bundle*`, no `config.json`, no `devices.json` |
| Cleanup | `msb list --format json` → `[]` |

Bridge secret: `bridge.ts` draws `randomBytes(32)` for every `start()` (per session), verified to differ between two
sessions; it never enters logs or argv.

## Commands

```sh
export PATH="/c/Users/u3847/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
node node_modules/vitest/vitest.mjs run companion/test/gateway/inject.test.ts companion/test/gateway/microsandbox.test.ts companion/test/gateway/config.test.ts companion/test/gateway/reconcile.test.ts
# 4 files, 68 passed | 1 skipped (the 0644 child-process case is POSIX-only)

OMB_SANDBOX_INTEGRATION=1 OMB_MSB_PATH=C:/Users/u3847/.msb/bin/msb.exe \
  node node_modules/vitest/vitest.mjs run companion/test/gateway/sandbox/inject.live.test.ts
# 1 passed
```

## Limits and what is not covered

- `msb create` does not run an image ENTRYPOINT on this runtime; the controller starts the process with
  `msb exec -d`, which is why the injector has an explicit `start` step.
- On Windows the POSIX permission assertions are covered through the injectable `ConfigFileAccess` seam; the real
  `0644` child-process case runs only on POSIX.
- `bundleProvider` is a seam: wiring it to the control plane's secret store (ciphertext at rest) is controller work
  outside this companion package. The desired-state files never hold the bundle.
- Not verified here: `docker build` (WSL2/HCS 0x80070569 on this host needs a reboot), real host credentials or a
  real browser session — those belong to GW-406.
