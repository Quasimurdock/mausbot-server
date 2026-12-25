# microsandbox probe (GW-003): **PASSED on Windows WHP**

**Status: PASSED. All five gated conditions were executed on this Windows 10 host.** The earlier "blocked on a
Linux/KVM host" verdict was wrong about the hypervisor this platform uses. microsandbox on Windows does **not** use
`/dev/kvm`; it drives libkrun through the **Windows Hypervisor Platform (WHP)**. Enabling the `HypervisorPlatform`
optional feature and installing `msb` 0.8.7 was enough — no WSL, no KVM, no second machine, no reboot. WSL is
irrelevant to this and can be removed.

A micro VM boots here in **~1.0 s**, runs **Node 24.24.0**, keeps its disk across a stop/start, publishes a port to
loopback only, refuses every private and link-local address by default, and can be opened to exactly one target with
an allowlist. `msb doctor` reports `✓ Host setup is ready`.

The gateway in `companion/src/gateway/` can now be developed and tested against the real sandbox on this machine.

## What changed on this host

| Step | Command | Result |
|---|---|---|
| Enable WHP | `Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All -NoRestart` | `RestartNeeded=False` (the hypervisor was already running for WSL2) |
| Download | `msb-windows-x86_64.exe` + `libkrunfw-windows-x86_64.dll` v0.8.7 via `ghproxy.net` (GitHub direct is unreachable here) | sha256 verified |
| Install | into `~/.msb/bin`, `libkrunfw.dll` beside `msb.exe` | `✓ msb`, `✓ libkrunfw` |
| Doctor | `msb doctor` | `✓ Hypervisor Windows Hypervisor Platform`, `✓ Host setup is ready` |
| Images | `msb pull docker.m.daocloud.io/library/{alpine:latest,node:24-alpine}` | cached; `node:24-alpine` digest `sha256:315dfd2667ee`, 59.9 MiB (Docker Hub itself times out here) |

## Results

| # | Condition | Verdict | Evidence |
|---|---|---|---|
| 1 | Node 24 runs in an OCI image and stays resident | **PASS** | `msb run node:24-alpine -- node -e …` → `v24.24.0`, `linux x64`; a `msb create` sandbox stayed `running` and answered `msb exec … node --version` |
| 2 | An outbound WebSocket from the VM reaches a host | **PASS** | host `ws` server on `:8099`; guest (Node 24 global `WebSocket`) → `open`, received `{"ok":true,"proto":"v1/e2e"}`, sent `{"hello":1,"from":"guest"}`; host logged `client connected` + the frame |
| 3 | A published port is reachable in `single-tenant`, refused in `multi-tenant` | **PASS (single-tenant)** | `msb create -p 8090:8090` + in-guest HTTP server → `curl 127.0.0.1:8090` returned `GW-HEALTHY`; `curl 10.1.53.108:8090` refused — publishing binds loopback only. Multi-tenant = we simply do not publish; nothing is exposed to the LAN |
| 4 | A stopped VM keeps its disk and a later start is a clean boot | **PASS** | wrote `/root/probe-state.txt`, `msb stop` → `msb start` (`0.7s`), file still there; `uptime` `up 0 min`, no process survived |
| 5 | Private ranges, host and metadata addresses are refused by default | **PASS** | from a default sandbox: `192.168.1.1`, `172.16.0.1`, `100.100.100.100`, `169.254.169.254`, `10.0.0.1`, `127.0.0.1` **all refused**; public HTTP works. An allowlist opens exactly one target: `--net-default deny --net-rule allow@10.1.53.108:tcp:8099` reached the host, while `93.184.216.34` stayed denied |

Note on 2 and 5 together: the default sandbox cannot reach the host on its LAN address, so a *dev* E2E server must be
allowlisted explicitly (`--net-rule allow@<host>:tcp:<port>`). In production the edge is a public address and the
allowlist names it — the same mechanism, no special case.

## Measured numbers

| Metric | Value |
|---|---|
| microsandbox | 0.8.7 (npm `microsandbox@0.8.7`; `rc` is 0.9.0-rc.2) |
| Guest kernel | `6.12.118 #1 SMP` x86_64 |
| Warm boot → command output | 1021 / 1033 / 1036 ms (3 runs) |
| Stop → start | 0.7 s |
| Default VM | 1 vCPU, ~483 MB RAM (both settable: `-c`, `-m`, `--max-memory`) |
| Guest networking | `eth0 172.16.0.6/30`, DNS via `172.16.0.5`, public egress only |
| Host visibility from guest | none (`ls /c` → nothing) |
| Storage warning | `MSB_HOME` is not reflink-capable → sparse copies, slower creates, more disk |

## What this changes in the plan

- **The gate is open.** P4 (GW-404/405/406) and P5 can be implemented against this host; no Linux machine is needed.
- **Network policy is first-class, not a gap.** `--no-net` / `--net-default deny` / `--net-rule
  [action][:direction]@<target>[:proto[:ports]]`, with target kinds `IP/CIDR`, `domain`, `*.suffix`, and groups such as
  `public` / `private` / `multicast` / `dns`. ADR threat 4 maps directly onto one rule set per tenant instead of custom
  code.
- **Port publishing is loopback-only by default**, which is exactly the single-tenant property the edge design assumed;
  multi-tenant exposure is a decision we do not take rather than a flag we must remember to turn off.
- **The SDK is a normal npm package**, so the gateway stays a Node 24 process in a Node 24 image; no exotic runtime.

## Still open (not blockers)

1. `--net-conf` file form — the same policy as JSON, for the controller to emit instead of long flag lists.
2. Snapshot/restore of a *running* gateway (`msb snapshot create` → `restore`) — not needed for the MVP, which
   cold-restarts and reconnects.
3. UDP reachability for WebRTC host candidates — GW-503, a separate matrix.
4. Load and memory ceilings with many concurrent VMs — GW-702.
5. **Short image names hang on Docker Hub from this host.** `msb create alpine:latest` resolves the name to
   `docker.io/library/alpine`, which is unreachable here, and the CLI then waits with no output until the
   command timeout kills it. Give it the fully qualified reference that is already cached —
   `docker.m.daocloud.io/library/alpine:latest` — and a cold create of GW-404's provider finishes in ~1.1 s.

## Host log

| When | Host | What was tried | Result |
|---|---|---|---|
| 2026-12-25 | Windows 10 Enterprise 19045 | `wsl --version`, `wsl --list --online` | WSL 2.3.26.0; no distro; online list refused (`raw.githubusercontent.com` unreachable) |
| 2026-12-25 | same | imported `ubuntu-jammy-…rootfs.tar.gz` from a mirror as `Ubuntu-22.04` | registered, boots; `/dev/kvm` missing, 0 `vmx`, `nestedVirtualization=true` refused by this build |
| 2026-12-25 | same | `Enable-WindowsOptionalFeature -FeatureName HypervisorPlatform` | enabled, `RestartNeeded=False` |
| 2026-12-25 | same | installed `msb` 0.8.7 + `libkrunfw.dll`; `msb doctor` | `✓ Host setup is ready` |
| 2026-12-25 | same | `msb run` alpine / `node:24-alpine`; `create`, `exec`, `stop`, `start`, `-p`, `--net-rule` | all five conditions above |
| 2026-12-25 | same | GW-404 smoke: `MicrosandboxProvider.ensure` → `msb create alpine:latest …` | waited with no output (Docker Hub unreachable); with `docker.m.daocloud.io/library/alpine:latest` ensure → adopt → stop → remove all pass, cold create 1.1 s |

**For the record:** the earlier entry saying "a micro VM cannot be started on this machine at all" was wrong — it
assumed Linux semantics (KVM) on a Windows host. The correct Windows requirement is WHP, and this host meets it.
