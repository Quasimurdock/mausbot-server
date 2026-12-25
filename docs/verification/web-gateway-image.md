# Web gateway OCI image (GW-401)

**Status: built and verified through msb on this Windows WHP host; the `docker build` path is written but was not
executed here** (Docker Desktop's WSL2 engine cannot deploy its distro on this machine: `WSL CreateVm HCS
0x80070569`, needs a Windows reboot). Everything below is real output from 2026-12-25 unless marked otherwise.

## Result

| Item | Value |
|---|---|
| Base image | `docker.m.daocloud.io/library/node:24-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70` (Node 24.24.0, alpine 3.25.1) |
| Gateway layer | `398,848` bytes (389.5 KiB), diff_id `sha256:c040c17ca11a93d94eb6475c66d866878fa52ed2aadd840b5103ca593d7683a7` |
| Docker archive (msb route) | `175,136,768` bytes, sha256 `9c3180424f3529c6214fec54976d3e8eb84cbc3e20d21542a1d2b8c13ae90d4f` |
| Loaded image | `omb-gateway:0.1.0`, msb digest `sha256:82596a62bb6def70ba62d80aa5ce783b029507d066689f22e75fef8c377efaab`, msb `Size: 167.0 MiB` (uncompressed: the base archive alone is 174,734,336 bytes) |
| Files in the image | 77 files, 25 directories |
| User | `1000:1000` (`node:node`) |
| Entrypoint | `node /app/companion/src/gateway/main.ts` |
| Ports | `EXPOSE 8080 8090` (edge `0.0.0.0:8080`, health `127.0.0.1:8090` by default) |
| Healthcheck | `node -e "fetch('http://127.0.0.1:8090/healthz', …)"` |
| Node inside the sandbox | `v24.24.0` |
| `/healthz` inside the sandbox | `200` / `ok` |
| `devices.json`, test vectors, tests, private keys | none (see evidence below) |

## Files added

- `deploy/gateway/Dockerfile` — Docker build (context: repository root).
- `deploy/gateway/Dockerfile.dockerignore` — BuildKit ignore file for `-f deploy/gateway/Dockerfile .`.
- `deploy/gateway/.dockerignore` — same rules, for tools that look for a sibling `.dockerignore`.
- `deploy/gateway/build-image.mjs` — builds and loads the same image without Docker, using only Node 24 built-ins
  and `msb`.
- `deploy/gateway/verify-image.mjs` — boots the image in a real `msb` sandbox, runs the checks below, cleans up.
- `docs/verification/web-gateway-image.md` — this record.

No existing source, test, package manifest or documentation file was changed.

## What runs in the image

The gateway process needs the runtime closure of `companion/src/gateway/main.ts` and nothing else:

- 9 gateway modules: `main.ts`, `config.ts`, `health.ts`, `status.ts`, `edge.ts`, `edge-page.ts`, `runtime.ts`,
  `bridge.ts`, `browser-auth.ts`
- 9 e2e modules they import: `noise.ts`, `credentials.ts`, `phone.ts`, `session.ts`, `signal.ts`,
  `webrtc-carrier.ts`, `webrtc-ndc.ts`, `webrtc-werift.ts`, `yamux.ts`
- `companion/package.json` (`"type": "module"`; Node 24 detects `.ts` modules without it, but shipping it is explicit)
- `jose@6.2.10` — the only bare import in that closure (`browser-auth.ts`). Zero dependencies, `dist/webapi` (56 JS
  files), `package.json`, `LICENSE.md` = 58 files.

Not in the image, and not needed at runtime:

- `ws` — only `companion/src/e2e/relay-client.ts` imports it; the relay route is out of scope for v1 and the file is
  not in the closure. `phone.ts` uses Node's built-in `WebSocket`.
- Optional WebRTC implementations (`node-datachannel`, `werift`) — loaded lazily by variable specifier only when
  `carrier: true`; without them the gateway logs `carrier_attempt_failed` and stays on the WebSocket.
- All host-side gateway modules (`backup.ts`, `host-agent.ts`, `microsandbox.ts`, `provision.ts`, `reconcile.ts`,
  `revoke.ts`, `sandbox.ts`, `state-db.ts`), `companion/src/state.ts` and `tunnel-gzip.ts`, `companion/test/`,
  `companion/src/e2e/vectors/` (the test credential vectors), `docs/`, `release-next/`, `devices.json`, `.git`.

### File list (msb route)

```text
app/companion/package.json
app/companion/src/e2e/credentials.ts
app/companion/src/e2e/noise.ts
app/companion/src/e2e/phone.ts
app/companion/src/e2e/session.ts
app/companion/src/e2e/signal.ts
app/companion/src/e2e/webrtc-carrier.ts
app/companion/src/e2e/webrtc-ndc.ts
app/companion/src/e2e/webrtc-werift.ts
app/companion/src/e2e/yamux.ts
app/companion/src/gateway/bridge.ts
app/companion/src/gateway/browser-auth.ts
app/companion/src/gateway/config.ts
app/companion/src/gateway/edge-page.ts
app/companion/src/gateway/edge.ts
app/companion/src/gateway/health.ts
app/companion/src/gateway/main.ts
app/companion/src/gateway/runtime.ts
app/companion/src/gateway/status.ts
app/node_modules/jose/package.json
app/node_modules/jose/LICENSE.md
app/node_modules/jose/dist/webapi/index.js
app/node_modules/jose/dist/webapi/jwe/compact/decrypt.js
app/node_modules/jose/dist/webapi/jwe/compact/encrypt.js
app/node_modules/jose/dist/webapi/jwe/flattened/decrypt.js
app/node_modules/jose/dist/webapi/jwe/flattened/encrypt.js
app/node_modules/jose/dist/webapi/jwe/general/decrypt.js
app/node_modules/jose/dist/webapi/jwe/general/encrypt.js
app/node_modules/jose/dist/webapi/jwk/embedded.js
app/node_modules/jose/dist/webapi/jwk/thumbprint.js
app/node_modules/jose/dist/webapi/jwks/local.js
app/node_modules/jose/dist/webapi/jwks/remote.js
app/node_modules/jose/dist/webapi/jws/compact/sign.js
app/node_modules/jose/dist/webapi/jws/compact/verify.js
app/node_modules/jose/dist/webapi/jws/flattened/sign.js
app/node_modules/jose/dist/webapi/jws/flattened/verify.js
app/node_modules/jose/dist/webapi/jws/general/sign.js
app/node_modules/jose/dist/webapi/jws/general/verify.js
app/node_modules/jose/dist/webapi/jwt/decrypt.js
app/node_modules/jose/dist/webapi/jwt/encrypt.js
app/node_modules/jose/dist/webapi/jwt/sign.js
app/node_modules/jose/dist/webapi/jwt/unsecured.js
app/node_modules/jose/dist/webapi/jwt/verify.js
app/node_modules/jose/dist/webapi/key/export.js
app/node_modules/jose/dist/webapi/key/generate_key_pair.js
app/node_modules/jose/dist/webapi/key/generate_secret.js
app/node_modules/jose/dist/webapi/key/import.js
app/node_modules/jose/dist/webapi/lib/asn1.js
app/node_modules/jose/dist/webapi/lib/base64.js
app/node_modules/jose/dist/webapi/lib/buffer_utils.js
app/node_modules/jose/dist/webapi/lib/content_encryption.js
app/node_modules/jose/dist/webapi/lib/crypto_key.js
app/node_modules/jose/dist/webapi/lib/deflate.js
app/node_modules/jose/dist/webapi/lib/helpers.js
app/node_modules/jose/dist/webapi/lib/invalid_key_input.js
app/node_modules/jose/dist/webapi/lib/is_key_like.js
app/node_modules/jose/dist/webapi/lib/jwe_algorithms.js
app/node_modules/jose/dist/webapi/lib/jwe_decrypt.js
app/node_modules/jose/dist/webapi/lib/jwe_encrypt.js
app/node_modules/jose/dist/webapi/lib/jwk_metadata.js
app/node_modules/jose/dist/webapi/lib/jwk_to_key.js
app/node_modules/jose/dist/webapi/lib/jws_algorithms.js
app/node_modules/jose/dist/webapi/lib/jws_sign.js
app/node_modules/jose/dist/webapi/lib/jws_verify.js
app/node_modules/jose/dist/webapi/lib/jwt_claims_set.js
app/node_modules/jose/dist/webapi/lib/key.js
app/node_modules/jose/dist/webapi/lib/key_algorithm.js
app/node_modules/jose/dist/webapi/lib/key_descriptor.js
app/node_modules/jose/dist/webapi/lib/key_management.js
app/node_modules/jose/dist/webapi/lib/key_options.js
app/node_modules/jose/dist/webapi/lib/options.js
app/node_modules/jose/dist/webapi/lib/signing.js
app/node_modules/jose/dist/webapi/lib/type_checks.js
app/node_modules/jose/dist/webapi/util/base64url.js
app/node_modules/jose/dist/webapi/util/decode_jwt.js
app/node_modules/jose/dist/webapi/util/decode_protected_header.js
app/node_modules/jose/dist/webapi/util/errors.js
```

Plus one directory entry owned by the runtime user: `/run/omb-gateway` (`0700 node:node`), where the controller can
inject the enrollment bundle. `/tmp` is `1777 root:root` from the base image.

## Dockerfile (for Docker builders)

```sh
docker build -f deploy/gateway/Dockerfile -t omb-gateway:0.1.0 .
```

- `ARG NODE_IMAGE=docker.m.daocloud.io/library/node:24-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70`
  — digest-pinned; override with `--build-arg NODE_IMAGE=...` on an unreachable-Docker-Hub host (the same digest through
  a mirror). Keep in sync with `BASE_DIGEST` in `build-image.mjs`.
- No `# syntax=` directive and no frontend features: BuildKit does not need to pull a Dockerfile frontend image.
- Stage `deps`: `npm install --no-audit --no-fund --ignore-scripts --omit=dev jose@6.2.10`, then drops
  `jose/dist/types`. **Needs npm registry access at build time** (unlike the msb route, which uses the workspace's
  installed `node_modules/jose`).
- Stage `runtime`: three explicit `COPY` groups — `companion/package.json`, the 9 gateway files, the 9 e2e files —
  plus `jose` from `deps`. Nothing else from the context can enter the image.
- `ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=256 HOME=/home/node`; `WORKDIR /app`.
- `RUN mkdir -p /run/omb-gateway && chown node:node /run/omb-gateway && chmod 0700 /run/omb-gateway && chmod -R go-w /app`
  — app code stays root-owned, read-only to `node`; `/tmp` is already `1777` in the base image.
- `USER node` (uid/gid 1000), `EXPOSE 8080 8090`.
- `HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]`.
  It calls `/healthz` on the default health listener (`config.ts`: `127.0.0.1:8090`). `node:24-alpine` has no curl.
- `ENTRYPOINT ["node", "/app/companion/src/gateway/main.ts"]` (Node 24 runs `.ts` directly; no flag needed).
  The base image's `docker-entrypoint.sh` is not used.

## Building the image without Docker (msb route, run on this host)

```sh
export PATH="/c/Users/u3847/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
node deploy/gateway/build-image.mjs            # optional: --tag omb-gateway:0.1.0 --out <tar> --no-load
```

What the script does (route 1, docker-archive surgery, Node 24 built-ins only):

1. `msb image save docker.m.daocloud.io/library/node:24-alpine -o <tmp>/base-….tar`
   (base archive: `174,734,336` bytes, sha256 `55e9961d456e5af0235b8b17eea66f638d73288417b32db903449ba4894467eb`).
   Before saving, it checks `msb image inspect` reports the pinned `BASE_DIGEST`.
2. Walks static relative imports from `companion/src/gateway/main.ts` to get the exact closure (18 files), refuses any
   bare package other than `jose`, and collects `node_modules/jose` (`package.json`, `LICENSE.md`, `dist/webapi/**`).
3. Writes one ustar layer (`app/`, `/run/omb-gateway/` with `0700 1000:1000`, all files `0644` root, mtime
   `2026-01-01T00:00:00Z`, uid/gid 0) and takes its sha256 as the layer diff_id.
4. Builds the image config: base config + `User: 1000:1000`, `WorkingDir: /app`,
   `Entrypoint: ["node","/app/companion/src/gateway/main.ts"]`, `Cmd: []`, `Env` + `NODE_ENV`, `NODE_OPTIONS`,
   `HOME`, `ExposedPorts {8080/tcp, 8090/tcp}`, `Healthcheck` (same command as the Dockerfile), one new `history`
   entry, and the new `diff_ids` entry. The config file name is the sha256 of the config bytes.
5. Writes the docker archive (new `manifest.json` with `RepoTags: ["omb-gateway:0.1.0"]`, new config, the four base
   layer directories copied byte-for-byte, the new `<diff_id>/{VERSION,json,layer.tar}`), then
   `msb image load -i <tar>` and `msb image inspect omb-gateway:0.1.0`.

Output (abridged; the full JSON includes the 77 paths):

```json
{
  "image": "omb-gateway:0.1.0",
  "base": "docker.m.daocloud.io/library/node:24-alpine",
  "baseDigest": "sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70",
  "layerDiffId": "sha256:c040c17ca11a93d94eb6475c66d866878fa52ed2aadd840b5103ca593d7683a7",
  "configDigest": "sha256:a6fe691a3e6a0c478b4e8dd085503c4461124af2e90d00d271d23b42b4274996",
  "archive": "C:\\Users\\u3847\\AppData\\Local\\Temp\\omb-gateway-image\\omb-gateway_0.1.0.tar",
  "archiveSha256": "9c3180424f3529c6214fec54976d3e8eb84cbc3e20d21542a1d2b8c13ae90d4f",
  "archiveBytes": 175136768,
  "imageDigest": "sha256:82596a62bb6def70ba62d80aa5ce783b029507d066689f22e75fef8c377efaab",
  "imageSize": "167.0 MiB"
}
```

Reproducibility: two independent runs (each re-saving the base archive) produced byte-identical archives —
`sha256 9c3180424f3529c6214fec54976d3e8eb84cbc3e20d21542a1d2b8c13ae90d4f` — and reloading kept the same msb image
digest `sha256:82596a62…`. Timestamps come from `SOURCE_DATE_EPOCH` (default `1767225600`); file ordering is sorted.

`msb image inspect omb-gateway:0.1.0` after load:

```text
Reference:            omb-gateway:0.1.0
Digest:               sha256:82596a62bb6def70ba62d80aa5ce783b029507d066689f22e75fef8c377efaab
Architecture:         amd64
OS:                   linux
Size:                 167.0 MiB
Config
  Entrypoint:         node /app/companion/src/gateway/main.ts
  Cmd:
  WorkingDir:         /app
  User:               1000:1000
  Env:
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    NODE_VERSION=24.24.0
    YARN_VERSION=1.22.22
    NODE_ENV=production
    NODE_OPTIONS=--max-old-space-size=256
    HOME=/home/node
Layers (5)
  1-4  base node:24-alpine layers
  5    sha256:c040c17ca11a93d94eb6475c66d866878fa52ed2aadd840b5103ca593d7683a7  (389.5 KiB)
```

A `msb image save omb-gateway:0.1.0` round-trip shows the same `ExposedPorts` (`8080/tcp`, `8090/tcp`),
`Healthcheck`, `User`, `Entrypoint` and `rootfs.diff_ids` in the stored config (msb re-canonicalises the layer on
import, so the re-exported diff_id differs; the config and files are identical).

## Verification in a real msb sandbox (WHP)

```sh
node deploy/gateway/verify-image.mjs
```

It creates `omb-gw-verify-<id>` from `omb-gateway:0.1.0` with a throwaway fake config
(`identityId/deviceId = verify-*`, all-zero psk, all-zero `remoteStatic` starting `0x04`, `hostUrl
ws://127.0.0.1:1/v1/e2e`), then checks and removes the sandbox. Output:

```json
{
  "image": "omb-gateway:0.1.0",
  "sandbox": "omb-gw-verify-my2r2grd",
  "node": "v24.24.0",
  "id": "uid=1000(node) gid=1000(node) groups=1000(node),1000(node)",
  "uid": "1000",
  "runDir": "700 node node",
  "tmpDir": "1777 root root",
  "appFiles": 77,
  "tsFiles": 18,
  "forbiddenFiles": 0,
  "pemBlockFiles": 0,
  "appWritable": false,
  "healthz": "200 \"ok\"",
  "readyz": "503 \"{\\\"state\\\":\\\"backoff\\\",\\\"carrier\\\":\\\"ws\\\",\\\"attempt\\\":1,\\\"retryable\\\":true}\"",
  "edge": "503",
  "gatewayProcess": "478 node      0:00 {MainThread} node /app/companion/src/gateway/main.ts",
  "imageDigest": "sha256:82596a62bb6def70ba62d80aa5ce783b029507d066689f22e75fef8c377efaab",
  "imageSize": "167.0 MiB",
  "ok": true
}
```

Notes on what this shows:

- `id` is `uid=1000(node)`; the sandbox's default exec user is the image `USER` (`1000:1000`), and the gateway
  process started with `msb exec -d … -- node /app/companion/src/gateway/main.ts` runs as `node`.
- `node --version` is `v24.24.0` (the base image's Node; matches the probe's record).
- `/app` is root-owned and not writable by `node` (`touch /app/.verify-write` fails).
- The gateway answers `GET 127.0.0.1:8090/healthz` with `200` and `ok` while it is in `backoff` (the fake host is
  unreachable at `127.0.0.1:1`); `/readyz` is `503 {"state":"backoff",…}` and the edge, configured without `auth`,
  fails closed with `503` — both expected for this fixture.
- Running `node /app/companion/src/gateway/main.ts` with no config prints
  `{"event":"config_invalid","code":"config_source","field":"OMB_GATEWAY_CONFIG_FILE","detail":"gateway config:
  OMB_GATEWAY_CONFIG_FILE is not set"}` to stderr and exits `2`.

`msb 0.8.7` observation: `msb create <image>` boots the VM but does **not** run the image `ENTRYPOINT` by itself
(`ps` shows only kernel threads until a command is started; `msb inspect` does record `entrypoint: ["node",
"/app/companion/src/gateway/main.ts"]`, `user: "1000:1000"`, `workdir: "/app"`). The verification therefore starts
the gateway with `msb exec -d`. How the provider/controller starts it in production is GW-404/405 work, not this
image.

## No secrets, no `devices.json` in the image

Inside the sandbox (`msb exec … -- sh -c …`):

```text
$ find / -xdev -name "devices.json"
(no output, exit 1)
$ find /app / -xdev \( -name "v1.json" -o -name "vectors" -o -name "*.test.ts" -o -name "interop-server.ts" -o -name "gen-vectors.ts" \)
(no output)
$ find /app -type f | wc -l
77
$ find /app -type f -name "*.ts" | wc -l
18
$ grep -rlE '^-----BEGIN [A-Z0-9 ]+-----' /app | wc -l
0
$ touch /app/probe
touch: /app/probe: Permission denied
```

- The repo tracks no `devices.json` (`git ls-files` has none); nothing from the host data directory is copied — the
  Dockerfile and `build-image.mjs` copy only the 18 source files, `companion/package.json` and `jose`.
- The e2e test-credential vectors (`companion/src/e2e/vectors/v1.json`) are not in the closure and not in the image
  (`v1.json` / `vectors` find returns nothing).
- The only PEM-header strings in `/app` are two code lines in `jose` (`key/import.js`, `lib/asn1.js`) that *parse*
  PKCS#8; there is no PEM block at the start of any line (`grep -rlE '^-----BEGIN …'` finds 0 files).
- The fake `psk`/`remoteStatic` used during verification live only in a temp file copied to `/tmp` in the throwaway
  sandbox, never in the image or the repository.

## Not verified here / open items

1. **`docker build` was not run on this host.** Docker Desktop's engine cannot start: its WSL2 distro deployment
   fails with `WSL CreateVm HCS 0x80070569` (needs a Windows reboot, not attempted). CI or a Linux/Docker host must
   run `docker build -f deploy/gateway/Dockerfile -t omb-gateway:0.1.0 .` and then, in the container:
   `node --version` (24.x), `id` (uid 1000), `ls /run/omb-gateway` (0700 node), `/healthz` on 127.0.0.1:8090,
   and the absence checks above. The Dockerfile's COPY list, USER, EXPOSE, HEALTHCHECK and ENTRYPOINT mirror the
   metadata that the msb route was verified to carry.
2. **The Docker path installs jose from npm** (`npm install jose@6.2.10` in the `deps` stage); a build without
   registry access needs `--build-arg NODE_IMAGE=…` pointing at a mirror plus an npm registry/mirror. The msb route
   avoids the network by reading the workspace's `node_modules/jose` (pnpm store).
3. **The `.dockerignore` rules were not exercised by a real BuildKit run.** The Dockerfile copies an explicit file
   list, so even under the repository's root `.dockerignore` (which excludes `node_modules`, `docs`, tests, etc.) the
   image contents are unchanged; `release-next/` is never referenced by any `COPY`.
4. **`msb create` does not auto-run the image ENTRYPOINT in msb 0.8.7** (see above); the sandbox provider must
   launch the entrypoint (or the controller's runtime config) — tracked outside GW-401.
5. The Dockerfile leaves `jose`'s `README.md` in place (removed `dist/types` only); ~2 KB difference from the msb
   layer, no runtime effect.
6. The image is `linux/amd64` (the cached base digest). An arm64 image needs the arm64 base digest and a rebuild.

## Cleanup

`verify-image.mjs` always runs `msb stop` + `msb remove` on its own sandbox (and `msb list` shows no sandboxes
afterwards). Temp archives live under `%TEMP%\\omb-gateway-image` (Windows) or `/tmp/omb-gateway-image` (Linux); the
loaded image `omb-gateway:0.1.0` stays in the local msb image cache (`msb image rm omb-gateway:0.1.0` to drop it).