# Web gateway security negative suite (GW-701): **PASSED (negative-test layer)**

**Status: PASSED.** Cross-tenant HTTP/WebSocket access, forged `Host`/forwarding/identity headers, forged
`X-OMB-Loopback`, cross-tenant controller certificates, cross-identity sandbox access, secret searches across CLI
output, logs, argv, state DB/WAL and backups, edge request framing, and (opt-in, real microsandbox on WHP) cloud
metadata/private-range/host-loopback egress and inter-sandbox filesystem isolation were all exercised and refused or
found invisible. No real leak was found.

This is evidence for the security-negative layer only. It is **not** a production security certification; see
"What is not covered" at the end.

## Environment

| Item | Value |
|---|---|
| Date | 2026-12-25 |
| Host | Windows 10 Enterprise 19045, Windows Hypervisor Platform (WHP) |
| Node | v24.22.1 (`C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin`) |
| Test runner | vitest 4.1.11 (`node node_modules/vitest/vitest.mjs run ...`) |
| Sandbox runtime | msb 0.8.7 at `C:\Users\u3847\.msb\bin\msb.exe`; cached image `docker.m.daocloud.io/library/node:24-alpine` (fully qualified because a short Docker Hub name hangs on this host) |
| Repository | `D:\proj\mausbot-server`, HEAD `fb8d3d86` |
| openssl | `C:\Program Files\OpenSSL-Win64\bin\openssl.exe` (OpenSSL 3.6.0), used only for throwaway mTLS certificates |
| Isolation | every credential is generated per run (Ed25519 keys, JWTs, device tokens, psk, bridge secrets, certificates); `OMB_COMPANION_DIR` is pinned to `%TEMP%/omb-gw701-data-*` via `vi.hoisted` before gateway modules load; every file lives under `os.tmpdir()`; no real OpenMausBot data directory is read or written |

## Commands

```powershell
$env:PATH = "C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;" + $env:PATH

# Default suite: no VM, no KVM, no msb.
node node_modules/vitest/vitest.mjs run companion/test/gateway/security.test.ts

# Opt-in real microsandbox probes (WHP).
$env:OMB_SANDBOX_INTEGRATION = "1"
$env:OMB_MSB_PATH = "C:/Users/u3847/.msb/bin/msb.exe"
node node_modules/vitest/vitest.mjs run companion/test/gateway/security.test.ts

# Adjacent regressions and static gates.
node node_modules/vitest/vitest.mjs run companion/test/gateway/edge.test.ts companion/test/gateway/browser-channel.test.ts companion/test/gateway/host-agent.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.companion.build.json --noEmit
node node_modules/oxlint/bin/oxlint --deny-warnings companion/test/gateway/security.test.ts

# Cleanup check after the opt-in run.
& 'C:\Users\u3847\.msb\bin\msb.exe' list --format json    # []
```

## Results

### Threat → test → evidence

| Threat (ADR threat model) | Negative test (in `companion/test/gateway/security.test.ts`) | Evidence (assertion / output summary) | Verdict | Notes |
|---|---|---|---|---|
| Cross-tenant access: A's cookie/JWT on B's edge | `GW-701 cross-tenant isolation` → `rejects identity A's valid JWT and cookie on identity B's edge for HTTP and WebSocket upgrade, in both directions, without a stream` | A's valid JWT and cookie on B (and B's on A) return 401/403 with the single body `{"error":"unauthorized"}` and `content-type: application/json; charset=utf-8`, 401 carries `www-authenticate: Bearer realm="openmausbot-web-gateway"`; WS upgrade returns 401/403 and never `101`; `activeStreams` and `bridge.connections` stay 0; each identity's own token is 200 `{"ok":true}` | Rejected | Default suite |
| Cross-tenant access: same issuer and signing key, different `aud`/`tid` | `GW-701 cross-tenant isolation` → `rejects a same-issuer token for another identity or tenant with 401/403 and the one refusal body, accepting only its own audience` | tenant mismatch → 403; `aud` mismatch → 401; wrong-tenant token on A's WS upgrade → 403, no `101`; only A's own aud/tid reaches origin A, and origin B saw zero requests | Rejected | Default suite |
| Cross-tenant access: Host / forwarding / path aliases cannot rescue a foreign token | `GW-701 cross-tenant isolation` → `refuses A's token on B's edge even when Host, forwarding headers or path aliases name B` | A's token on B with `Host: b.internal`, `Host: localhost`, `Host: 127.0.0.1`, `X-Forwarded-Host`, `X-Forwarded-User`, `X-User`, `X-Auth-Request-User`, `Forwarded`, `/web-bob/...`, `//web-bob`, `?identity=web-bob` all stay 401 with the one refusal body; A's own token with a forged Host still reaches only origin A | Rejected | Default suite |
| Forged `Host` / forwarding headers used as identity | `GW-701 Host and forwarding headers are not identity` → `serves each gateway only its own origin for any Host and strips forged forwarding and identity headers` | Two marker origins (`origin-a`, `origin-b`); edge A never reaches origin B for any Host; forged `X-Forwarded-Host`/`X-Forwarded-User`/`X-User`/`X-Auth-Request-*`/`Forwarded`/`X-Real-IP` are stripped and replaced only by edge-owned values (`X-Forwarded-For` from remote socket, `X-Forwarded-Host` from the request Host, `X-Forwarded-Proto: http`) | Rejected / not trusted | Default suite |
| Forged `X-OMB-Loopback` direct to the bridge | `GW-701 forged X-OMB-Loopback` → `closes direct bridge connections for forged, missing, malformed or duplicated loopback headers without opening a stream, and accepts only the real secret` | Missing, wrong header name, one byte short, one byte long, non-base64url, case variant, flipped character, trailing token, internal space, duplicate headers (two good or good+bad), query-only value and a 20 KB head all close the connection with `activeStreams` 0; the real 32-byte base64url secret gets `200 {"ok":true}` | Rejected | Default suite |
| `X-OMB-Loopback` whitespace semantics | `GW-701 forged X-OMB-Loopback` → `treats leading and trailing whitespace around a correct loopback secret as HTTP OWS, so only the real secret opens a stream` | `X-OMB-Loopback:   <real secret>   ` is accepted as HTTP optional whitespace; this is the real secret padded, not a forgery; internal whitespace and variants still fail | Accepted (observed) | Observation, not a leak; see Findings |
| `X-OMB-Loopback` through the edge | `GW-701 forged X-OMB-Loopback` → `strips client loopback headers at the edge and writes exactly one session secret on HTTP and WebSocket upgrade` | Client `X-OMB-Loopback`, `x-omb-loopback`, `X-Omb-LoopBack` are stripped on HTTP and upgrade; origin/trap receives exactly one `x-omb-loopback` = the bridge secret; responses and forwarded headers contain none of the forged values or the JWT | Rejected / stripped | Default suite |
| HostAgent cross-tenant certificates | `GW-701 host agent cross-tenant certificates` → `rejects another identity's controller certificate, a wrong-CA certificate and no certificate for ensure/inspect, and never calls the provider` | Two agents (A allows `controller-a`, B allows `controller-b`); no cert, wrong-CA cert, controller-A cert on B, controller-B cert on A and a `serverAuth` cert on ensure/inspect are all 401/403 or a TLS error; `provider.calls` stays 0; audit has `no_client_certificate` / `certificate_untrusted` / `client_not_allowed` / `certificate_purpose` and no PEM, private key, certificate bytes or `omb_` token; the allowed controller gets 200 | Rejected | Default suite; needs openssl |
| Read another identity's sandbox volume/logs: name derivation | `GW-701 sandbox name and provider boundaries` → `derives an opaque one-way sandbox name per identity and emits deny-by-default network arguments` | `sandboxName("web-alice")` is `omb-gw-<12 hex>` of SHA-256, differs from Bob's and contains no `alice`/`bob`/`tenant`/`web-`; `egressRules` is only `allow@<host>:tcp:<port>` (plus `allow@dns` for a hostname); `createArgs` has `--no-net`, the identity's own name, one `--net-rule`, loopback-only `-p`, and no volume/mount flag or other identity's name | Invisible / deny-by-default | Default suite |
| Read another identity's sandbox volume/logs: agent and provider boundary | `GW-701 sandbox name and provider boundaries` → `scopes the host agent to one provider and validated sandbox names while the provider owns per-identity state` | Invalid names (`web-bob`, `web-alice`, `../omb-gw-...`, wrong length, uppercase, empty) → 400 `invalid_request` with zero provider calls; unknown routes (`/v1/exec`, `/v1/logs`, `/v1/files`, `/v1/volumes`, `/v1/read`) → 404 `not_found` with zero provider calls; a valid name belonging to the other identity → 200 `state: "missing"` from the single provider (no per-identity ACL in the agent); own name → 200 running on `127.0.0.1:8080`; provider only holds A's sandbox | Rejected (bad names/routes); isolation at provider/controller layer | Default suite; see Findings |
| Secret search: provision/rotate/revoke CLI output and store | `GW-701 secrets stay out of CLI output, logs, argv, state DB and backups` → `prints a new device token exactly once on stdout, keeps it off stderr and stores only its hash` | provision: one JSON line on stdout, token appears exactly once, stderr names the device id and no token, `devices.json` has SHA-256(token) and no token; rotate: one new token once on stdout, stderr is one `gateway.device.rotated` audit JSON with no old/new token, store has only the new hash; revoke: `{id, revoked:true}`, audit `gateway.device.revoked`, no token anywhere | Invisible | Default suite |
| Secret search: config, metrics, health, runtime, gateway and edge logs | `GW-701 secrets stay out of CLI output, logs, argv, state DB and backups` → `keeps psk, device tokens, bridge secrets and JWTs out of config, metrics, health, runtime and gateway logs` | `JSON.stringify(config)` and `Object.keys(config)` do not expose `secrets`/`psk`; `summarize(config)`, `parseConfig` refusal text, `renderMetrics`, `/healthz`, `/readyz`, `/metrics` (body+headers), failing and open `GatewayRuntime` statuses (failure `lastFailure` is the error name `"Error"`, not its message), `startGateway` events/stdout/stderr, real edge response headers/body and edge events contain none of: interop device token, derived psk (b64url and hex), fake psk, fake bridge secret, JWT or its signature; bridge secret is also absent from responses and logs | Invisible | Default suite |
| Secret search: argv, state DB, WAL, backup | `GW-701 secrets stay out of CLI output, logs, argv, state DB and backups` → `keeps secrets out of sandbox argv, msb runner arguments, the state database, its WAL and a backup` | `createArgs` JSON and all three recorded `msb` argv (inspect/create/inspect) contain no needle and no `/psk/`, `/token/`, `/secret/`, `/bearer/`, `/jwt/`-style text; live and closed `gateway-state.db` plus `-wal`/`-shm` and every file in the backup (manifest, state snapshot, devices.json) contain no needle; `appendAudit`/`setCredentialRef` with token- or psk-shaped text throw `StateSecretError`; `verifyStateDb` ok; `findPlaintextSecrets(backupDir, needles)` returns `[]`; devices file holds only SHA-256(token) | Invisible | Default suite |
| Edge request boundary: header overflow and contradictory framing | `GW-701 edge request boundary` → `rejects oversized headers and contradictory framing with 4xx before authentication and still serves a valid request` | 40 KB header + valid JWT → 431/400/413; two different `Content-Length` → 400; `Content-Length` + `Transfer-Encoding: chunked` → 400; `Content-Length: not-a-number` → 400; none return `200 {"ok":true}`; `activeStreams` 0, `bridge.connections` 0; a following valid request is 200 | Rejected (4xx) | Default suite; Node's 16 KB header cap yields 431 |
| Edge request boundary: large body | `GW-701 edge request boundary` → `refuses a 256 KiB anonymous POST body with the single 401 body and streams an authenticated 256 KiB upload unchanged` | 256 KiB anonymous POST `/echo` → 401 `{"error":"unauthorized"}`, no stream; the same 256 KiB with a valid JWT is echoed byte-for-byte (200) | Anonymous rejected; authenticated streamed | Default suite; edge has no request-body limit (streaming), see Findings |
| Sandbox → cloud metadata / private ranges / host loopback | `GW-701 live sandbox egress and filesystem isolation (opt-in)` → `denies cloud metadata, private ranges, host loopback and non-allowlisted targets while reaching only the allowlisted host endpoint` | `createArgs` from `MicrosandboxProvider` yields `--no-net` + one `--net-rule allow@10.1.53.108:tcp:<port>`; `msb inspect` policy: `default_egress: "deny"`, `default_ingress: "deny"`, 1 allow rule; from inside the VM, 169.254.169.254:80, 169.254.170.2:80, 100.100.100.200:80, 168.63.129.16:80, 100.64.0.1:80, 10.0.0.1:80, 172.16.0.1:80, 192.168.1.1:80 all get `HTTP/1.1 403 Forbidden` + `network_policy_denied`; `127.0.0.1:<host echo port>` → `error:ECONNREFUSED`; non-HTTP `PING` to 169.254.169.254:80 → `timeout`; the allowlisted `http://10.1.53.108:<port>/allowed` → `200 host-echo` | Rejected | **Opt-in real msb 0.8.7 + WHP** |
| Sandbox → another sandbox's storage / host filesystem | `GW-701 live sandbox egress and filesystem isolation (opt-in)` → `keeps two sandbox identities' filesystems, published ports and host paths isolated from each other` | Two sandboxes with distinct names and edge ports; B writes `/root/tenant-b.txt`; from A: `/root/tenant-b.txt` → `error:ENOENT`, `/` has only the image dirs, `/proc/mounts` has no host/tenant paths (overlay + `/.msb` virtiofs + kernel fs only), no host-marker file visible under `/`, `/tmp`, `/root`, `/mnt`, `/media`, `/home`, `/c` `/host` `/Users` `/d` do not exist, connecting to B's published guest port `127.0.0.1:<portB>` → `error:ECONNREFUSED`, `command -v msb` inside → empty; `msb list` showed only the two test sandboxes | Invisible / isolated | **Opt-in real msb 0.8.7 + WHP** |
### Raw key output

Default suite (twice, no `msb`, no VM):

```text
=== default run 1 ===
 Test Files  1 passed (1)
      Tests  15 passed | 2 skipped (17)
   Duration  4.23s (transform 688ms, setup 171ms, import 646ms, tests 3.09s, environment 0ms)
EXIT=0
=== default run 2 ===
 Test Files  1 passed (1)
      Tests  15 passed | 2 skipped (17)
   Duration  4.21s (transform 696ms, setup 192ms, import 643ms, tests 3.05s, environment 0ms)
EXIT=0
```

Opt-in live suite (twice, `OMB_SANDBOX_INTEGRATION=1 OMB_MSB_PATH=C:/Users/u3847/.msb/bin/msb.exe`):

```text
=== opt-in run 1 ===
 Test Files  1 passed (1)
      Tests  17 passed (17)
   Duration  8.50s (transform 681ms, setup 170ms, import 642ms, tests 7.35s, environment 0ms)
EXIT=0

=== opt-in run 2 ===
 Test Files  1 passed (1)
      Tests  17 passed (17)
   Duration  8.58s (transform 678ms, setup 184ms, import 626ms, tests 7.46s, environment 0ms)
EXIT=0
```

Adjacent regressions and static gates:

```text
edge.test.ts + browser-channel.test.ts + host-agent.test.ts:
 Test Files  3 passed (3)
      Tests  47 passed (47)
   Duration  10.00s (transform 575ms, setup 235ms, import 676ms, tests 8.22s, environment 0ms)

node node_modules/typescript/bin/tsc -p tsconfig.companion.build.json --noEmit   -> exit 0
node node_modules/oxlint/bin/oxlint --deny-warnings companion/test/gateway/security.test.ts -> exit 0
```

Live sandbox evidence, verbatim from the first opt-in run (`[gw701]` lines written to stdout by the test):

```text
[gw701] createArgs ["create","docker.m.daocloud.io/library/node:24-alpine","--name","omb-gw-a771548f2aab","--label","omb-identity=gw701-egress-e314d268","--no-net","--net-rule","allow@10.1.53.108:tcp:1456","-p","127.0.0.1:24385:24385"]
[gw701] policy {"default_egress":"deny","default_ingress":"deny","rules":[{"action":"allow","destination":{"cidr":"10.1.53.108/32"},"direction":"egress","ports":[{"end":1456,"start":1456}],"protocols":["tcp"]}]}
[gw701] egress {"targets":{"169.254.169.254:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"169.254.169.254\",\"message\":\"Request blocked by network policy.\"}"},"169.254.170.2:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"169.254.170.2\",\"message\":\"Request blocked by network policy.\"}"},"100.100.100.200:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"100.100.100.200\",\"message\":\"Request blocked by network policy.\"}"},"168.63.129.16:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"168.63.129.16\",\"message\":\"Request blocked by network policy.\"}"},"100.64.0.1:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"100.64.0.1\",\"message\":\"Request blocked by network policy.\"}"},"10.0.0.1:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"10.0.0.1\",\"message\":\"Request blocked by network policy.\"}"},"172.16.0.1:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"172.16.0.1\",\"message\":\"Request blocked by network policy.\"}"},"192.168.1.1:80":{"tcp":"accepted","head":"HTTP/1.1 403 Forbidden","body":"{\"code\":\"network_policy_denied\",\"domain\":\"192.168.1.1\",\"message\":\"Request blocked by network policy.\"}"},"127.0.0.1:1456":"error:ECONNREFUSED"},"allowed":{"status":200,"body":"host-echo"},"nonHttp":"timeout"}
[gw701] cleanup omb-gw-a771548f2aab stop=0 rm=0
[gw701] isolation list ["omb-gw-60c9227f978f","omb-gw-c8dd9ff68490"]
[gw701] isolation {"listed":[".msb","bin","dev","etc","home","lib","media","mnt","opt","proc","root","run","sbin","srv","sys","tmp","usr","var"],"markerB":"error:ENOENT","mounts":"overlay / overlay rw,relatime,lowerdir=/.msb/rootfs/lower,upperdir=/.msb/rootfs/upperfs/upper,workdir=/.msb/rootfs/upperfs/work,uuid=on 0 0\nmsb_runtime /.msb virtiofs rw,relatime 0 0\ndevtmpfs /dev devtmpfs rw,relatime,size=245780k,nr_inodes=61445,mode=755 0 0\nproc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\nsysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\ncgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\ndevpts /dev/pts devpts rw,nosuid,noexec,relatime,mode=600,ptmxmode=000 0 0\ntmpfs /dev/shm tmpfs rw,nosuid,noexec,relatime 0 0\n","hostVisible":[],"hostPathsOnDisk":[false,false,false,false],"otherEdge":"error:ECONNREFUSED"}
[gw701] cleanup omb-gw-c8dd9ff68490 stop=0 rm=0
[gw701] cleanup omb-gw-60c9227f978f stop=0 rm=0
[gw701] msb list after cleanup: []
```

After both opt-in runs, `msb list --format json` was `[]`.

## Findings / leaks

**Leaks: None.** No real credential was found in logs, state DB/WAL, backups, argv or CLI streams; no cross-tenant
read, write or sandbox access succeeded. No stop-line issue was found.

Observed, non-blocking properties recorded for the record:

1. **The loopback bridge accepts surrounding HTTP optional whitespace on the loopback header.** `#authorized` trims
   leading/trailing spaces and tabs from the header value before the constant-time comparison, so
   `X-OMB-Loopback:   <real secret>   ` is accepted. The value must still be the 32-byte per-session secret; internal
   whitespace, case variants, duplicates and wrong or malformed values are rejected (see the forged-header tests).
   Reproduction: send a raw HTTP request to the bridge with the session's real secret padded by spaces → 200. Effect:
   none beyond RFC 7230 OWS tolerance; not a bypass.
2. **The edge streams request bodies without a size ceiling, and the host agent is not a per-identity ACL.**
   - `edge.ts` caps the request head through Node's default 16 KB parser limit (431 observed) and sets
     `headersTimeout = 10_000`, but has no body-size limit: anonymous 256 KiB is 401 before proxying, an authenticated
     256 KiB body is streamed and echoed. A request-body ceiling belongs to the outer reverse proxy or GW-702.
   - `host-agent.ts` authenticates the controller by mTLS (CA chain, `clientAuth` EKU, optional `allowedClients`) and
     validates routes and `/^omb-gw-[0-9a-f]{12}$/` names, but has no per-identity ACL: an allowed controller can call
     `inspect`/`ensure` for any valid sandbox name and the one configured provider decides existence (`state:
     "missing"` for a name that does not exist). There is no `exec`, logs, files or volumes route (404), so files and
     logs are not reachable through the agent; identity scoping rests on the controller, the loopback-only listener and
     the provider/network boundary.
3. **Contract note for the opt-in egress probe.** With `--no-net` + one `--net-rule`, microsandbox 0.8.7's netstack
   accepts the TCP connection and then answers an HTTP request with `403 Forbidden` and `network_policy_denied`; a
   non-HTTP payload (`PING`) times out. The assertion therefore accepts a 403 policy denial, a timeout or a socket
   error, and rejects any 200/echo.

## Conclusion

- Default suite (no VM): **15 passed, 2 skipped** (the opt-in sandbox tests), stable over two runs (~4.2 s each).
- Opt-in live suite (`OMB_SANDBOX_INTEGRATION=1`): **17 passed**, stable over two runs (~8.5 s each) on msb 0.8.7 +
  WHP; `msb list` is `[]` after cleanup.
- Adjacent regressions (`edge`, `browser-channel`, `host-agent`): **47 passed**.
- `tsc -p tsconfig.companion.build.json --noEmit` and `oxlint --deny-warnings` on the new test: clean.
- **GW-701 verdict: PASS (negative-test layer).** Every listed threat item is rejected or invisible at the boundary
  under test. This is evidence for the security-negative test layer only and is **not** a production security
  certification.

### What is not covered

- Cross-host dual-active / epoch fencing and lease split-brain (GW-604); this suite runs one host and does not
  exercise two controllers.
- Real TLS termination and an outer reverse proxy: the browser edge here is plain HTTP on loopback; real mTLS
  certificates are exercised only on the host-agent listener.
- A real browser (cookie jar, same-site/CORS, CSP/HTML pages).
- Relay transport, relay-side tenancy, WebRTC carrier candidates and UDP reachability (GW-503).
- Production OCI image contents, digest pinning and enrollment-bundle injection (GW-401/GW-402); the opt-in tests use
  the cached `node:24-alpine` image and do not start a gateway inside the VM.
- Per-connection bandwidth, request-rate, disk and memory ceilings (GW-702).
- DNS rebinding and hostname allowlists: the opt-in egress target is a literal IP, so `allow@dns` was checked only at
  the argv level.
- Multi-tenant microsandbox deployment profiles (all sandboxes here run `single_tenant` with loopback-only publishes).
- Real OpenMausBot user data, real secrets or production credentials: every credential in this suite is generated per
  run or is the public E2E test vector.