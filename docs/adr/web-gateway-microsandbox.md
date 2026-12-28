# ADR: a web gateway per identity, in its own micro VM

- **Status:** accepted, MVP scope (2026-12-25)
- **Task:** GW-002 of the web gateway plan (D:\proj\_kb\mausbot-vs-openbot-connectivity\web-gateway-microsandbox-task-plan.md)
- **Code so far:** `companion/src/gateway/` (config, state machine, health, provisioning, sandbox provider, single-host reconcile), tests in `companion/test/gateway/`
- **GW-604 addition:** host-side epoch fencing (`payload1.gw`), protocol and enforcement below; evidence in `docs/verification/web-gateway-fencing.md`

## Context

A browser should reach this computer's origin the way a paired phone does: over the same E2E session, with the same
device identity the host already understands. Two things must not happen on the way there.

1. The browser must not get a device token. A token in a web page is a token in every extension, proxy log and shared
   laptop that page ever touches.
2. The host must not learn to trust "the web". Today the host authorises a device by its Noise handshake and its
   `DeviceRecord`; a shared web process that held many identities would either hold many psks in one address space or
   ask the host to believe a header.

So the unit of deployment is **one web identity = one host `DeviceRecord` = one sandbox = one psk**. Nothing is shared
between two identities: not the process, the volume, the logs, the memory, or the credential.

## Decision

```text
browser ──HTTPS/WSS──► edge reverse proxy (TLS, per-tenant routing, may run several replicas)
                            │
                            ▼
                   one micro VM per identity  (microsandbox)
                     └─ Node gateway, holding only that identity's bundle
                          ├─ browser side: auth, HTTP/WS proxy, reconnect page
                          ├─ E2E side: dial() → Noise_NKpsk0 → yamux (+ optional DataChannel)
                          └─ one yamux stream per browser TCP connection
                            ▼
                   mausbot-server origin (unchanged)
```

- The gateway is a **phone**, not a server: it reuses `companion/src/e2e/` and adds no wire format.
- The control plane keeps the identity table, desired state, sandbox lifecycle, routing and backups. It does **not**
  hold live session keys, and it can run several replicas.
- The host keeps only `tokenHash`. The bundle carries the derived `psk` and the transport key's public half, so the
  gateway never needs the `omb_` token itself.
- The platform label (`web-gateway/<semver>` in `payload1.app`) is **display only**. Authorisation stays with the
  host's device authentication and its `cloudDesktopAccess` / `browserControlAccess` flags.

### What each part can see

| Part | Sees | Cannot see |
|---|---|---|
| Browser | its own session cookie/JWT, the origin's traffic | psk, device token, other identities' traffic |
| Edge proxy | browser↔edge TLS, per-identity route | the E2E plaintext; the loopback secret after it sets it |
| Gateway (sandbox) | its own psk and transport key, its origin traffic | other identities' bundles, host files, other sandboxes |
| Control plane DB | identity rows, ciphertext refs, desired state | plaintext bundles, live session keys |
| Host origin | an ordinary paired device | that a web gateway exists beyond the `app` label |

## Threats and controls

| # | Threat | Control in this design |
|---|---|---|
| 1 | Cross-tenant access: identity A's browser reaching B's gateway or origin | A's JWT is bound to `aud = <identityId>`; the edge refuses a token for another identity (401/403); the loopback secret differs per session; `X-OMB-Loopback` from a client is stripped and re-set by the edge |
| 2 | Bundle leak through logs, argv, images, backups | bundle by file or secret channel, mode 0600, deleted after read; secrets are non-enumerable in config; logs carry a field name, never a value; metrics carry an 8-hex identity label; backups hold ciphertext refs only |
| 3 | Malicious `Host` / `X-Forwarded-User` header fooling the gateway | the gateway never trusts identity headers; it authenticates with the control plane's JWT (signature, `iss`, `aud`, `sub`, `exp`) and ignores `X-Forwarded-*` for authorisation |
| 4 | Sandbox escape into the host network, private ranges or cloud metadata | micro VM boundary; egress policy denies private ranges, host addresses and metadata endpoints; only the host's E2E endpoint (or relay) is allowed; no `allow all` private rule |
| 5 | Snapshot backup carries a live psk | never back up a running VM's memory; restore = fresh sandbox from image + re-injected bundle; encrypted credential store with a KMS/vault reference |
| 6 | Dual active sessions after a failover: two gateways "are" one device | one lease per identity with a monotonic epoch; the host enforces the control-plane-signed epoch in `payload1.gw` against a persisted high-water mark per flagged gateway device and closes the old session before answering a higher epoch (GW-604, below); cross-host failover stays disabled until the lease (GW-602/603) is wired to mint `gw` declarations |
| 7 | A compromised gateway replays another identity's handshake | psk is per device and per host key (`HMAC(SHA256(cred), "omb-e2e psk v1"‖keyId)`); the host identifies the device from the handshake, not from anything the gateway claims |
| 8 | A removed device keeps dialing forever | 4001 (or `removed` inside the session) puts the gateway in `stopped`, which never retries (GW-102); the controller destroys the sandbox and the route |

## MVP scope and exclusions

In scope: one Linux/KVM host, `single-tenant` microsandbox deployment, published edge port behind an outer reverse
proxy, one identity per sandbox, provisioning/revocation by an admin command, single-host restart.

Out of scope for the MVP, and stated as such to users:

- cross-host active/standby (lease and failover are GW-602/603 and stay off by default; the host-side fencing precondition GW-604 is in place, the gateway dialer does not mint `gw` yet),
- multi-tenant microsandbox deployment (its config disables published ports),
- relay route for web gateways (direct WS only; a relay would need the admission value and a different threat model),
- per-tenant bandwidth billing,
- sharing one sandbox between two identities under any configuration.

## Why microsandbox

It gives each identity its own kernel-adjacent boundary with a small footprint and an OCI image, which matches the
"one real device" shape: a long-lived Node process with its own disk and its own copy of the code. What it does not
give — leases, entry routing, cross-host placement — is the control plane's job, and the design does not pretend
otherwise. If its probe (GW-003) fails a hard condition (Node 24 in the VM, inbound port in `single-tenant`, or
outbound WS to the host), the fallback is OpenSandbox or Agent Sandbox + gVisor/Kata with the same per-identity unit.

## Consequences

- More processes than a shared gateway, so the controller must reconcile desired state (GW-405) rather than start
  things by hand.
- Provisioning becomes a host-side, audited operation (GW-303/304), not a page feature.
- Tests can run without KVM for everything above the transport (state machine, auth, proxy, provider abstraction), and
  the Linux-only parts are opt-in (`OMB_SANDBOX_INTEGRATION=1`), which keeps `pnpm test` honest on a laptop.

## Protocol addition: host-side epoch fencing (GW-604)

Threat 6 (two gateways "are" one device after a failover) needs the host to tell a newer gateway from an older one
and to drop the older one when the newer arrives. GW-604 adds one optional field to `payload1` and one host-side
rule; nothing else on the wire changes. Normative text: `companion/src/e2e/README.md`, "Host-side epoch fencing".

- **Wire.** `payload1.gw = { "e": <uint64 epoch>, "s": "<control-plane signature>" }`, optional. `e` is a JSON
  integer ≥ 1; `s` is strict b64u of exactly 64 bytes (Ed25519). A `payload1` without `gw` is byte-for-byte what the
  handshake already defines, so old clients and ordinary phones are unaffected; a malformed `gw` closes 4001.
- **Signed context.** Ed25519 over
  `"omb-gw-fence.v1" ‖ 0x00 ‖ u32be(len(deviceId)) ‖ deviceId ‖ u32be(len(sandboxId)) ‖ sandboxId ‖ u64be(epoch)`,
  where `deviceId` is the host `DeviceRecord` id and `sandboxId` is the sandbox bound to that device. The context
  string keeps these signatures from being reused as any other control-plane signature.
- **Trust.** The host is configured with one or more trusted control-plane Ed25519 public keys (raw 32 bytes). With
  no trusted key, a web-gateway device is refused: fencing fails closed.
- **Host enforcement (devices flagged as web gateways only).** A gateway-flagged `DeviceRecord` stores its bound
  `sandboxId` and a persisted `highWaterEpoch`. A handshake from that device is admitted only when `gw` verifies for
  that device and sandbox and `e > highWaterEpoch`. On acceptance the host closes that device's existing live
  sessions first, persists `e`, then answers message 2. Old, equal, forged and rolled-back epochs close 4001; a
  flagged device has no way in without a valid `gw`. Non-gateway devices and clients without `gw` behave exactly as
  before, and `payload1.app` stays display-only — the flag is host-side.
- **Why the host and not the control plane.** The control plane can be partitioned or hold stale state; only the
  host sees both live sessions. Making the epoch monotonic and durable at the host is what turns "one lease" into
  "one active session".
- **Scope note.** This is the host-side precondition only. Cross-host failover (lease acquisition, GW-602/GW-603)
  stays disabled by default until the control plane mints `gw` declarations and the gateway passes them through
  `DialOptions.gw` (`PhoneSessionOptions.gw`); the companion sidecar must call `E2ERegistry.setGatewayFencing` with
  the operator's trusted keys and flag gateway devices with `DeviceRegistry.bindGateway`.
- **Tests.** `companion/test/e2e/fencing.test.ts`, V6 malformed-`gw` cases and V10 in `companion/src/e2e/vectors/v1.json`,
  recorded in `docs/verification/web-gateway-fencing.md`.
