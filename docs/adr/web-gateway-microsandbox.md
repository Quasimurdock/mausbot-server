# ADR: a web gateway per identity, in its own micro VM

- **Status:** accepted, MVP scope (2026-12-25)
- **Task:** GW-002 of the web gateway plan (D:\proj\_kb\mausbot-vs-openbot-connectivity\web-gateway-microsandbox-task-plan.md)
- **Code so far:** `companion/src/gateway/` (config, state machine, health, provisioning, sandbox provider, single-host reconcile), tests in `companion/test/gateway/`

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
| 6 | Dual active sessions after a failover: two gateways "are" one device | one lease per identity with a monotonic epoch; **cross-host failover stays disabled until the host-side fencing of GW-604 exists**; the host closes the old session when a higher epoch arrives |
| 7 | A compromised gateway replays another identity's handshake | psk is per device and per host key (`HMAC(SHA256(cred), "omb-e2e psk v1"‖keyId)`); the host identifies the device from the handshake, not from anything the gateway claims |
| 8 | A removed device keeps dialing forever | 4001 (or `removed` inside the session) puts the gateway in `stopped`, which never retries (GW-102); the controller destroys the sandbox and the route |

## MVP scope and exclusions

In scope: one Linux/KVM host, `single-tenant` microsandbox deployment, published edge port behind an outer reverse
proxy, one identity per sandbox, provisioning/revocation by an admin command, single-host restart.

Out of scope for the MVP, and stated as such to users:

- cross-host active/standby (blocked on GW-604 fencing),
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
