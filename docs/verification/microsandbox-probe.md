# microsandbox probe (GW-003): not run yet — blocked on a Linux/KVM host

**Status: BLOCKED.** Nothing below has been executed. The development host for this repository checkout is Windows
with no WSL distribution and no KVM, so a micro VM cannot be started here at all. This file records the exact probe
and the decision it gates, so the first Linux/KVM machine can run it verbatim and paste the output back.

Until this probe passes, **P4 (GW-404, GW-405, GW-406) and P5 stay unimplemented**, and nothing claims the gateway
runs in a sandbox. The gateway code in `companion/src/gateway/` is transport-level and does not depend on it.

## What must be true for the plan to continue

| # | Condition | Why it is a hard gate |
|---|---|---|
| 1 | Node 24 runs inside a microsandbox OCI image and stays resident | the gateway is a Node 24 process; the host's `engines` says `>=24` |
| 2 | An outbound WebSocket from the VM reaches a host on the test network | that is the E2E session; without it there is no device |
| 3 | A published inbound port is reachable in `single-tenant` and refused in `multi-tenant` | the MVP edge design depends on that exact difference |
| 4 | A stopped VM keeps its disk and a later start is a clean boot | provisioning and reconciliation assume no state survives in memory |
| 5 | Private ranges, host addresses and cloud metadata are refused by default | threat 4 of the ADR; a permissive default would invalidate the isolation claim |

If 1, 2 or 3 fails, stop and evaluate OpenSandbox, or Agent Sandbox with gVisor/Kata, before writing any provider code.
If 5 fails, the deployment is not multi-tenant safe no matter what the edge does.

## Probe script (run on the Linux/KVM host)

Prerequisites: Linux with KVM (`/dev/kvm` readable by the runner), the pinned microsandbox SDK installed in a scratch
directory, a test host reachable over the network, and Node 24 on the host machine (not in the VM).

```sh
set -eu
mkdir -p /tmp/omb-gw-probe && cd /tmp/omb-gw-probe
npm init -y >/dev/null
# Pin exactly; record the resolved version in the results table below.
npm install microsandbox@<PINNED_VERSION>
node --version && npx microsandbox --version 2>/dev/null || true
```

1. **Node 24 resident.** Start an OCI Node image, run `node --version` in it, then a loop that prints a heartbeat every
   second for five minutes. Record the version string and the image digest.
2. **Outbound WebSocket.** Run `companion/src/e2e/interop-server.ts` on the test host (it prints one JSON line with the
   URLs). From inside the VM, open `ws://<test-host>:<port>/v1/e2e` with the vector device token and keep the session
   open for five minutes; record the ready line and that no ping timed out.
3. **Inbound port.** Publish the gateway's health port (8090) and the edge port (8080). From another machine, `curl
   /healthz` and `/readyz`. Repeat with the `multi-tenant` deployment configuration and record whether publishing is
   refused (expected) or silently ignored (a failure).
4. **Restart semantics.** Stop the VM, start it again, and record what it kept: disk contents, environment, and whether
   anything in memory (a session, a listener) came back. Expected: disk only, clean boot.
5. **Network policy.** From inside the VM, attempt TCP to `169.254.169.254`, to the host's private address, to
   `10.0.0.0/8`, `192.168.0.0/16`, `100.64.0.0/10` and to loopback of the host; attempt UDP to the same. Record
   allowed/refused for each, for both deployment configurations.

Also record: the microsandbox version and image digests, the host kernel, and the exact commands, so the matrix can be
reproduced.

## Results (fill in on the Linux host)

| Candidate | microsandbox version | OCI image digest | Pass/Fail | Notes |
|---|---|---|---|---|
| 1. Node 24 resident | — | — | not run | — |
| 2. Outbound WS | — | — | not run | — |
| 3. Inbound port (single / multi) | — | — | not run | — |
| 4. Restart keeps disk only | — | — | not run | — |
| 5. Private/metadata refused | — | — | not run | — |

## What the probe does not prove

- That the gateway's own E2E session survives a microsandbox pause/resume. It should not be relied on; the controller
  restarts the VM and the gateway reconnects (GW-102/103).
- UDP reachability for WebRTC host candidates. That is GW-503, a separate matrix.
- Anything about load, memory ceilings or noisy neighbours. That is GW-702.
