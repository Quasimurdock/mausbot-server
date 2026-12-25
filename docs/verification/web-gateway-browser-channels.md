# Web gateway browser channels (GW-206): verification record and Go/No-Go

**Status: Go — all ten browser-channel categories pass (13 integration tests), repeated runs stable on 2026-12-25 at
HEAD `dc7ef74a`.** This is the integration layer only: a real `E2ESession` against a real host process, the real
`LoopbackOriginBridge` and the real authenticated edge listener in-process. It is **not** real microsandbox / real
browser M2 acceptance — that is GW-406.

## What was added

| File | Role |
|---|---|
| `companion/test/gateway/browser-channel.test.ts` | GW-206 browser channel suite: authentication, cross-tenant refusal, header injection, HTTP/1.1 keep-alive, chunked upload/download, Range, SSE, WebSocket upgrade, disconnect cleanup |
| `docs/verification/web-gateway-browser-channels.md` | This record |

No existing source, test or document was changed. Two test-only host details were built inside the test file:

- The default host is the real interop fixture (`companion/src/e2e/interop-server.ts`) spawned exactly as in
  `edge.test.ts`, and the phone side is a real `dial()` → Noise_NKpsk0 → yamux `E2ESession`.
- The fixture origin has no route that reflects request headers, so the header-injection and upstream-chunked tests
  spawn a second minimal host process from the test (`node --input-type=module -e <script>`). That host imports the
  same `E2ESession.computer`, `acceptWebSocket`, `generateKeyPair`, `psk` code from `companion/src/e2e/`, and its
  origin is in that host process because that is where the E2E streams end. It prints the same
  `{direct, k, deviceToken}` ready line as the fixture, so the tests use it through the same real dial path.

No KVM, no network, no real OpenMausBot data directory. The Ed25519 signing key pair, a wrong key pair, every JWT and
the fixture P-256 key / device token are generated per run. Assertions check that tokens, `psk`, and (where known) the
bridge secret do not appear in edge responses, reconnect pages, header echo responses or gateway log events.

## Environment

| | |
|---|---|
| Date | 2026-12-25 |
| Host | Windows 10 Enterprise (`Microsoft Windows NT 10.0.19045.0`) |
| Node | v24.22.1 (`C:\Users\u3847\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin`) |
| vitest | 4.1.11 |
| Commit | `dc7ef74a` |

## Commands

```sh
export PATH="/c/Users/u3847/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
node node_modules/vitest/vitest.mjs run companion/test/gateway/browser-channel.test.ts
node node_modules/vitest/vitest.mjs run companion/test/gateway/edge.test.ts companion/test/gateway/bridge.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.companion.build.json --noEmit
node node_modules/oxlint/bin/oxlint --deny-warnings companion/test/gateway/browser-channel.test.ts
```

## Results by category

| Category | Test | Result | Notes |
|---|---|---|---|
| Authentication | `authentication > rejects missing, expired, malformed, wrong-signature and identity-header-only credentials with one 401 body, opening no stream` | PASS | No token, forged `X-Forwarded-User`/`X-User`/`X-Auth-Request-User` only, expired `exp`, `not-a-jwt`, `aaa.bbb.ccc`, valid JWT signed by a different Ed25519 key → all 401 with body exactly `{"error":"unauthorized"}`, `application/json`, `www-authenticate: Bearer realm="openmausbot-web-gateway"`, and no internal reason string. `session.activeStreams` = 0 and `bridge.connections` = 0 after the refusals (nothing reached the bridge). Valid Bearer → 200 `{"ok":true}`; configured cookie `omb_gw` → 200 |
| Cross-tenant | `cross-tenant isolation > rejects another identity's valid token (wrong aud or tid) with 401/403 without reaching the origin, then accepts this gateway's own token` | PASS | Same issuer and signing key, but `aud=web-bob` + `tid=tenant-b` → 403 (tenant mismatch is checked first when `auth.tenant` is set); `tid=tenant-b` only → 403; `aud=web-bob` only → 401. Body and `content-type` are byte-identical to an ordinary rejection; origin untouched (streams 0, bridge connections 0). This gateway's own token (`aud=web-alice`, `tid=tenant-a`) → 200, so the refusal is not a blanket deny |
| Header injection | `header injection > strips client loopback and identity headers, overwrites forwarding metadata, drops credentials and keeps Host at the origin` | PASS | Three mixed-case `X-OMB-Loopback` values (`forged`, `also-forged`, `third-forged`) reach the origin as exactly one `x-omb-loopback` equal to the bridge session secret. `X-Forwarded-For` = `127.0.0.1`, `X-Forwarded-Host` = client `Host` `origin.example:8443`, `X-Forwarded-Proto` = `http`. `X-Real-IP` and `Forwarded` absent. `X-Forwarded-User`, `X-User`, `X-Auth-Request-User` absent. `Authorization` absent. Gateway cookie `omb_gw` stripped, other cookie `app=keep` kept. `Host` preserved (`origin.example:8443`). An unauthenticated 401 page from the same edge did not contain the live bridge secret |
| HTTP/1.1 keep-alive | `HTTP/1.1 keep-alive > serves several requests in sequence on one browser TCP connection without crossing responses` | PASS | Four sequential requests on one raw TCP socket with `Connection: keep-alive`: chunked `GET /api/health`, `Content-Length: 64` `GET /bytes?n=64`, chunked `POST /echo` (`hello`), chunked `GET /api/health`. Every response is complete and correctly delimited (chunked terminator or `Content-Length`), bodies are not crossed, the socket is still open after the fourth response, and `activeStreams`/`bridge.connections` return to 0 |
| Chunked upload | `chunked upload > forwards a multi-chunk Transfer-Encoding: chunked POST body to the fixture origin with identical bytes` | PASS | 100,000 deterministic bytes in six chunks (1, 255, 4096, 16384, 65537, 13727) to fixture `POST /upload`; the fixture origin reports `{bytes: 100000, sha256}` equal to the SHA-256 of the sent bytes |
| Chunked upload | `chunked upload > keeps the upstream request chunked without inventing a content-length` | PASS | The in-test echo host origin reports `transfer-encoding: chunked` and no `content-length` on the forwarded request, with identical bytes and SHA-256 |
| Chunked download | `chunked download > streams a chunked origin response back to the browser in chunks before the upload finishes, with identical bytes` | PASS | `POST /echo` with a chunked request and `Connection: close`: the browser sees the 200 head with `Transfer-Encoding: chunked` and no `Content-Length` after only the first 16 KiB request chunk, while the request is still open; the full 48 KiB stream is echoed byte-for-byte |
| Range | `Range > returns 206 with Content-Range and the exact byte slice for Range requests through the edge` | PASS | `/bytes?n=64` with `bytes=10-19` → 206, `Content-Range: bytes 10-19/64`, `Content-Length: 10`, exact bytes; `bytes=60-` → 206 `bytes 60-63/64`; no Range → 200 / 64; `bytes=99-100` → 416 `bytes */64` |
| SSE | `SSE > streams text/event-stream events through the edge without buffering or aggregation` | PASS | `/sse?events=3&size=6&gapMs=60`: the first data chunk arrives before the stream ends (no `event: end` in it), events arrive across ≥2 distinct data chunks, first-to-last data chunk span ≥ 60 ms (nominal ~180 ms); all three `id:` events and `event: end` present |
| WebSocket upgrade | `WebSocket upgrade > upgrades with the configured cookie and echoes several frames including a large binary frame` | PASS | Cookie `omb_gw` → 101 with correct `Sec-WebSocket-Accept`; four masked client frames (text 10 B, binary 64 B, text 300 B, binary 40,000 B) echoed as binary frames with identical payloads; masked close → server close frame → socket closes; `activeStreams` and `bridge.connections` return to 0 |
| WebSocket upgrade | `WebSocket upgrade > rejects an upgrade without credentials with 401 and opens no stream` | PASS | Upgrade carrying only `X-Forwarded-User`/`X-User` → 401 `{"error":"unauthorized"}`, socket closed, no stream and no bridge connection |
| Disconnect cleanup | `disconnect cleanup > closes in-flight HTTP and WebSocket proxies and reclaims bridge connections when the host session ends` | PASS | With `/hang` (SSE in flight) and `/ws` both open (2 active streams, ≥2 bridge connections), SIGTERM to the fixture: the session closes, both client sockets close, and `activeStreams` and `bridge.connections` return to 0 |
| Disconnect cleanup | `disconnect cleanup > answers the next keep-alive request with the 503 reconnect page after the host stops, then resumes with the same cookie` | PASS | Full `startGateway` runtime: first response on a keep-alive connection is 200. After the fixture is killed, the next request on the same connection returns a complete 503 reconnect page (`content-type: text/html`, `retry-after: 2`, `Content-Length`, `RECONNECT_TEXT`/`RETRY_TEXT`) instead of hanging, and the page contains no token, `psk`, fixture URL, close code or error name. After restarting the fixture on the same port, the same (old) cookie gets 200 again. Gateway log events contain no token or `psk` |
## Raw output (key lines)

`node node_modules/vitest/vitest.mjs run companion/test/gateway/browser-channel.test.ts` (run 1 of 2):

```text
 RUN  v4.1.11 D:/proj/mausbot-server

 Test Files  1 passed (1)
      Tests  13 passed (13)
   Start at  15:42:14
   Duration  4.53s (transform 518ms, setup 204ms, import 445ms, tests 3.54s, environment 0ms)
```

Second consecutive run:

```text
 Test Files  1 passed (1)
      Tests  13 passed (13)
   Start at  15:42:19
   Duration  4.49s (transform 505ms, setup 190ms, import 444ms, tests 3.53s, environment 0ms)
```

Existing gateway suites (nothing broken):

```text
node node_modules/vitest/vitest.mjs run companion/test/gateway/edge.test.ts companion/test/gateway/bridge.test.ts
 Test Files  2 passed (2)
      Tests  17 passed (17)
   Duration  7.24s (tests 5.92s)
```

Static checks:

```text
node node_modules/typescript/bin/tsc -p tsconfig.companion.build.json --noEmit   -> exit 0
node node_modules/typescript/bin/tsc -p tsconfig.server.json --noEmit            -> exit 0 (this one includes companion/test)
node node_modules/oxlint/bin/oxlint --deny-warnings companion/test/gateway/browser-channel.test.ts -> exit 0
```

Verbose per-test durations on the final run (13 tests, 3.24 s of test time): auth 231 ms, cross-tenant 116 ms, header
injection 281 ms, keep-alive 79 ms, chunked upload 55 ms + 258 ms, chunked download 58 ms, Range 67 ms, SSE 253 ms,
WS upgrade 77 ms + 107 ms, disconnect cleanup 270 ms + 1173 ms. The disconnect reconnect test is the slow one because
it waits through the runtime's real backoff (1 s base) for the restarted fixture.

## Degradations and issues found

**No bugs found in `edge.ts`, `bridge.ts`, `browser-auth.ts`, `config.ts` or `main.ts`, and no category was
downgraded: all ten categories are PASS on the first run and on every repeat.** The points below are recorded so
nothing is silently passed; none changes a verdict.

1. **Browser keep-alive is terminated at the edge; each proxied request opens a new loopback bridge connection and a
   new yamux stream.** `edge.ts` proxies each request with `connection: close, agent: false`, and `bridge.ts` opens one
   stream per accepted loopback connection. Externally HTTP/1.1 keep-alive is preserved (one browser socket served
   four complete, non-crossed responses), but the origin does not see one persistent tunnel per browser connection:
   the cost is one yamux stream setup per request. No correctness impact; recorded as an observation, not a
   degradation.
2. **`Transfer-Encoding: chunked` is decoded and re-framed on each hop** (browser → edge body is re-chunked to the
   origin; origin → edge chunked response is stripped of hop-by-hop headers and re-chunked to the browser). This is
   RFC 7230 hop-by-hop behaviour and was verified: the origin sees `transfer-encoding: chunked` with no
   `content-length`; the browser sees a chunked response that streams before the upload ends.
3. **401 and 403 differ only in `www-authenticate`** (present on 401, absent on 403) while the body is byte-identical
   `{"error":"unauthorized"}` and `content-type` is the same. That is the auth contract; the refusal body is
   indistinguishable as required.
4. **HTTP/1.1 pipelining (several requests written before the first response) was not asserted** — only sequential
   reuse of one keep-alive connection was tested, which is what GW-206 asks for. Node's HTTP server serializes
   pipelined requests, but that is not proven by this suite.
5. **TLS is not exercised.** The edge listens plain HTTP in these tests, so `x-forwarded-proto` is `http`; the
   `https` branch depends on `request.socket.encrypted` and belongs to the TLS-terminating deployment (GW-406).
6. **The 10 s upstream response-header timeout was not re-exercised here** — `edge.test.ts` covers the 504 page. An
   SSE body that never ends (`/hang`) is unaffected because its headers arrive immediately.

## What this does not prove

- **Integration layer only, not M2 acceptance.** Every case runs a real `E2ESession` (Noise `NKpsk0` + yamux) to a
  real host process (`companion/src/e2e/interop-server.ts`, or the in-test echo host using the same
  `E2ESession.computer` / `acceptWebSocket` code), the real `LoopbackOriginBridge` and the real authenticated edge
  (`listenEdge`) in-process on Windows 10. It does **not** run a real microsandbox VM, a real browser, a real TLS
  terminator or the gateway OCI image. Real microsandbox / real browser end-to-end acceptance is GW-406.
- No KVM, no real OpenMausBot data directory (`devices.json`, bundle files), no network. All credentials are
  throwaway values generated at test time.

## Conclusion: **Go** for GW-206

- All required categories pass: authentication, cross-tenant refusal, header injection, HTTP/1.1 keep-alive,
  chunked upload, chunked download, Range, SSE, WebSocket upgrade, disconnect cleanup.
- No degradations, no source bug; the observations above are behavioural notes only and do not block the browser
  channel at this layer.
- Risk statement: the channel is proven only at the integration layer against the Windows host process. Real
  browser, TLS and the microsandbox boundary remain gated by GW-406.

## Tree state after the run

`git status --porcelain` shows only new untracked files from this task (`companion/test/gateway/browser-channel.test.ts`
and this record) plus other parallel work that was already untracked (`companion/src/gateway/backup.ts`,
`companion/test/gateway/backup.test.ts`, `release-next/`). No tracked file was modified.