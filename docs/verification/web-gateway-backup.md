# Web gateway backup and restore (GW-605): runbook and drill record

**Status: partially done — the backup inventory, backup/restore implementation, isolated Fake-provider drill, runbook
and RPO/RTO targets are in place and passed on 2026-12-25. Production restore is not claimed.** The gateway OCI image
(GW-401), enrollment-bundle injection (GW-402) and epoch fencing (GW-604) do not exist yet, so the
"fresh sandbox → image + encrypted secret → connect by epoch" part of the restore is marked **pending** below, not
simulated.

## What was built

| File | Role |
|---|---|
| `companion/src/gateway/backup.ts` | backup inventory, manifest, `backupController`, `restoreController`, `RESTORE_PLAN`, `findPlaintextSecrets` |
| `companion/test/gateway/backup.test.ts` | 9 tests: manifest/digests, plaintext-secret scan, restore, post-restore reconcile, boundaries |
| `docs/verification/web-gateway-backup.md` | this runbook and drill record |

### `companion/src/gateway/backup.ts` API

| Export | Purpose |
|---|---|
| `BACKUP_MANIFEST` | static inventory: what a backup holds, and what it must never hold |
| `backupController({ stateDb?, dbPath?, devicesFile?, outDir, now?, manifest? })` | `GatewayStateDb.backupTo` (`VACUUM INTO`) into a new or empty directory, optional `devices.json` copy, `manifest.json` with file name, bytes, sha256 and `verifyStateDb` result; returns `{ directory, manifestFile, manifest, stateDbFile, devicesBackupFile?, durationMs }` |
| `restoreController({ backupFile, manifestFile?, dbPath, devicesFile?, devicesSource? })` | checks the manifest digest when present, verifies the backup and the copy with `verifyStateDb`, refuses an existing target, restores `devices.json`, returns the restored identities with their desired state, `manifestChecked`, verification and `durationMs` |
| `RESTORE_PLAN` | ordered restore steps with honest status (`implemented`, `pending-gw-402`, `pending-gw-604`) |
| `findPlaintextSecrets(dir, needles)` / `listBackupFiles(dir)` | binary-safe scan of a backup directory for literal secrets and `omb_…` token-shaped text |
| `BackupError` (`code`) | stable failure codes: `BACKUP_OUT_DIR`, `BACKUP_STATE_DB`, `BACKUP_VERIFY_FAILED`, `BACKUP_DEVICES`, `BACKUP_SECRET`, `RESTORE_ARGUMENT`, `RESTORE_TARGET_EXISTS`, `RESTORE_CHECKSUM_MISMATCH`, `RESTORE_MANIFEST`, `RESTORE_BACKUP_CORRUPT`, `RESTORE_DEVICES` |

`backupController` writes only the state database copy (named `state-<ISO timestamp>.db`), an optional `devices.json`
copy and `manifest.json`. The output directory must be new or empty; a non-empty directory is refused without being
touched. A `devices.json` that carries an `omb_…` value, a non-SHA-256 `tokenHash`, or a secret-shaped field name
(`token`, `psk`, `secret`, …) is refused with `BACKUP_SECRET` instead of being copied.

## Backup manifest

### Backed up

| Item | Contains secret? | Source | State | Notes |
|---|---|---|---|---|
| Controller state database | No | `GatewayStateDb` SQLite file (`identities`, `observed`, `leases`, `credential_refs`, `audit`) | Included | `VACUUM INTO` standalone copy; integrity, schema version, row counts and sha256 recorded in the manifest |
| Credential store / key-custody references | No (references only) | `credential_refs.ciphertext_ref`, repeated in `manifest.credentialRefs` | Included | Opaque KMS/vault references; the ciphertext and its key stay in the secret store, which must be backed up by that system |
| Device token hash store | No (hashes only) | `devices.json` (`id` + `tokenHash` and grants/routes) | Included (optional `devicesFile`) | A copy cannot authenticate a device; only the SHA-256 hash is stored, never the `omb_…` token |
| Gateway OCI image digest / config | No | `SandboxSpec.image` per identity in the state DB, plus deployment config | **Pending GW-401** | The gateway image does not exist yet; `manifest.context.ociImage` is `pending`, inventory state `pending-gw-401`, until a digest is supplied |
| Host public key | No | Host E2E transport public key (`remoteStatic` public half) | Included when supplied (`manifest.hostPublicKey`, `manifest.hostKeyId`) | Public half only; the host private key never leaves the origin host. Otherwise `context.hostPublicKey` is `pending` |
| Routing config | No | Outer reverse proxy / per-identity edge route | Included when supplied (`manifest.routing`) | Rebuilt from the deployment configuration; otherwise `context.routing` is `pending` |

### Explicitly not backed up

| Item | Contains secret? | Why |
|---|---|---|
| Running VM memory snapshot | **Yes** (live psk, transport key) | A snapshot carries the live credential; a restore is always a fresh sandbox from the image plus a re-injected bundle |
| Plaintext psk | **Yes** | Derived from the device token and the host public key; re-derived by the control plane and re-injected after the sandbox exists (GW-402) |
| Plaintext device token (`omb_…`) | **Yes** | Returned once by provision/rotate; only its SHA-256 hash is kept on disk |
| Host private key | **Yes** | Stays on the origin host; the control plane keeps only the public key |
| Bridge loopback secret | **Yes** | Generated per open browser session in memory by `LoopbackOriginBridge`; never persisted or backed up |

## Runbook

Prerequisites: Node 24 (`node:sqlite` is used), the gateway controller data directory (`OMB_COMPANION_DIR`) that
contains `gateway-state.db` and `devices.json`, and writable backup storage outside that directory. The controller
process/CLI that would drive the loop is not wired yet; reconciliation is invoked in-process as shown below. Run the
commands from the repository root.

### 1. Backup (old host)

```sh
node --experimental-strip-types --input-type=module -e '
import { backupController } from "./companion/src/gateway/backup.ts";
const data = process.env.OMB_COMPANION_DIR;
const [outDir] = process.argv.slice(1);
const result = backupController({
  dbPath: `${data}/gateway-state.db`,
  devicesFile: `${data}/devices.json`,
  outDir,
  now: Date.now(),
  manifest: {
    hostPublicKey: process.env.OMB_HOST_PUBLIC_KEY,
    hostKeyId: process.env.OMB_HOST_KEY_ID,
    routing: { edgeHost: process.env.OMB_GATEWAY_EDGE_HOST ?? "127.0.0.1" },
  },
});
console.log(JSON.stringify(result.manifest, null, 2));
' /secure/backups/gw-2026-12-25
```

- `outDir` must not exist or must be empty; the command refuses to overwrite an existing backup.
- `manifest.context.ociImage` stays `pending` until GW-401 pins an image digest; pass `ociImage` when it exists.
- Copy the finished directory off the host (object storage or another machine) as part of the same operation. That
  off-host copy is not automated in GW-605.
- Do not snapshot, export or copy the disk or memory of a running sandbox.

### 2. Verify the backup

```sh
node --experimental-strip-types --input-type=module -e '
import { findPlaintextSecrets, listBackupFiles } from "./companion/src/gateway/backup.ts";
const [dir, ...needles] = process.argv.slice(1);
console.log(listBackupFiles(dir));
console.log(findPlaintextSecrets(dir, needles));
' /secure/backups/gw-2026-12-25 "$OMB_TOKEN_TO_CHECK" "$OMB_PSK_TO_CHECK"
```

Expected: only `manifest.json`, `state-….db` and (if present) `devices.json`; `findPlaintextSecrets` returns `[]`. On
a shell with `grep`, `grep -rInaE 'omb_[A-Za-z0-9_-]' /secure/backups/gw-2026-12-25` must print nothing. Note that
the manifest names the excluded categories (`plaintext-psk`, `plaintext-device-token`) — names, never values.

### 3. Restore on the new host

The new host starts with an empty data directory; do not point the restore at an existing `gateway-state.db`.

```sh
node --experimental-strip-types --input-type=module -e '
import { restoreController } from "./companion/src/gateway/backup.ts";
const [backupFile, manifestFile, targetDir] = process.argv.slice(1);
const result = restoreController({
  backupFile,
  manifestFile,
  dbPath: `${targetDir}/gateway-state.db`,
  devicesFile: `${targetDir}/devices.json`,
});
console.log(JSON.stringify({ identities: result.identities, verification: result.verification, durationMs: result.durationMs }, null, 2));
' /secure/backups/gw-2026-12-25/state-2026-12-25T02-00-00-000Z.db /secure/backups/gw-2026-12-25/manifest.json "$OMB_COMPANION_DIR"
```

The restore verifies the manifest digest, `integrity_check` and schema version, copies the database and
`devices.json` (refusing existing targets), verifies the copies again and reads the identities back through
`GatewayStateDb`. After it succeeds, `new GatewayStateDb(`${targetDir}/gateway-state.db`)` opens directly and can be
handed to `new Reconciler({ provider, store })`.

### 4. Reconcile empty sandboxes on the new host (implemented)

Start the controller with the restored state and the new host's `SandboxProvider`, then run one reconcile pass
(`reconcileOnce()`). For each `running` identity the reconciler inspects its own provider and `ensure()`s a fresh
sandbox; `revoked` identities are removed and never ensured; `stopped` identities are inspected and never started.
The observations in the backup (`last_state`, `edge`, `observed`) are the old host's snapshot and are overwritten by
this pass; they are never used as evidence that a sandbox is alive.

### 5. Re-inject the enrollment bundle (pending GW-402 — not implemented)

After the sandbox exists, the control plane must write the identity's enrollment bundle (derived psk, transport
public key, host URL, browser auth) into the sandbox as a `0600` temporary file and delete it after read; every
restart of the sandbox needs a fresh injection. No code does this yet; `RESTORE_PLAN` marks the step
`pending-gw-402`.

### 6. Connect by epoch (pending GW-604 — not implemented)

The gateway should dial with an epoch above the host's persisted high-water mark and the host should close the
previous session for that device. Leases exist in the `leases` table but are not wired, and host-side fencing is not
built. Cross-host active/standby stays disabled; a single-host drill only shows that the old sandboxes are discarded
or removed, not fenced. `RESTORE_PLAN` marks the step `pending-gw-604`.

### 7. Decommission the old host

Tear down the old host's sandboxes only after the new host's pass has created replacements (or immediately if the old
host is lost). Any old sandbox left running is an unfenced duplicate until GW-604 exists; an operator must remove it
or destroy the old host.

## RPO / RTO targets

| Target | Value | Basis |
|---|---|---|
| RPO (recovery point objective) | **15 minutes** of controller state (desired state, generations, credential references, audit) | A backup is one small SQLite file (49,152 bytes / four identities in the drill) and took 24–41 ms. Schedule every 15 minutes and after every provision, revoke, rotate or desired-state change. Until the off-host copy is automated, RPO for losing the host itself is unbounded (manual copy). Secrets are not at risk: ciphertext and keys live in KMS/vault and device tokens are held by users. |
| RTO (recovery time objective) | **30 minutes** for one host, single-tenant MVP | Measured state restore is 25–32 ms and the backup is 24–41 ms; the budget is dominated by operator steps (detect loss, provision a host, start the controller, create sandboxes). The end-to-end "browser can reach the origin again" portion depends on GW-401/402/604 and is not measured. |
| Backup retention | keep daily + pre-change backups, never overwrite a backup directory | `backupController` refuses a non-empty output directory; retirement is an operator action. |

## Drill record (2026-12-25)

Environment: Windows 10 Enterprise 19045 (x64), Node v24.22.1, vitest 4.1.11 (`win32-x64`). All data stayed in
`os.tmpdir()` directories; no real OpenMausBot data directory, no `msb`, no network. The device token, psk and bridge
secret were fake values generated inside the test (`omb_…` provisioned into a temporary `devices.json`, psk derived as
`HMAC-SHA256(SHA256(token), "omb-e2e psk v1" ‖ keyId)`, constant fake bridge secret).

Command:

```sh
node node_modules/vitest/vitest.mjs run companion/test/gateway/backup.test.ts --reporter=verbose
```

Result: **9 passed (9)**. Actual `[gw605]` timing lines from the run:

```text
[gw605] backup 40.548 ms (49152 bytes state db)
[gw605] restore 28.226 ms
[gw605] backup 24.519 ms, restore 27.674 ms, pass 4 identities
```

Across the runs recorded while finishing this task the spread was backup 23.9–40.5 ms and restore 24.8–31.5 ms.

### Scenario

Old host (isolated directory, `GatewayStateDb` + `Reconciler` + `FakeSandboxProvider`):

- `id-alice`: `desired=running`, sandbox created and running on the old provider.
- `id-bob`: `desired=revoked` through `reconciler.revoke()`; old sandbox removed, row `removed=true`.
- `id-carol`: `desired=stopped` through `reconciler.desiredStopped()`; old sandbox stopped.
- `id-dave`: `desired=revoked` written to the store without reconciling (`removed=false`); its sandbox is still up
  on the old provider.
- One fake device provisioned into `devices.json` (only its `tokenHash` is stored), credential references set for
  alice and bob, two audit entries, a `manifest` context with a fake host public key, key id and routing.

### What the drill measured

| Acceptance item | Result | Test |
|---|---|---|
| Backup manifest complete; state copy exists and verifies; sha256 matches | **Passed** — `manifest.json` + `state-2026-12-25T02-01-00-000Z.db` + `devices.json` only; `verifyStateDb` reports `ok`, `integrity=ok`, `schemaVersion=1`, `identities=4`; sha256/byte count match | `GW-605 backupController > writes a verified state backup, a manifest with digests and the inventory, and no plaintext secret` |
| Backup contains no plaintext psk/token/bridge secret | **Passed** — binary scan of every backup file for the fake token, derived psk (base64url and hex) and fake bridge secret found nothing; `findPlaintextSecrets` returned `[]`; no `omb_[A-Za-z0-9_-]` token shape anywhere; manifest and state database contain only references/descriptions | same test |
| Restore a test identity onto a new host | **Passed at the state + Fake-provider layer** — all 4 identities, generations, sandbox names, `removed` flags and desired states match the old store; `devices.json` restored with hash only; `id-alice` is re-created in the new world (one `ensure`, running, edge recorded) | `GW-605 restore drill > restores every identity and its desired state onto a new host`, `… > reconciles the restored host onto fresh sandboxes, removes revoked identities and stays idempotent` |
| Restored world does not trust or duplicate the old sandboxes | **Passed** — the new reconciler touched only its own provider (old provider call count unchanged); a sandbox pre-seeded for revoked `id-dave` on the new provider was removed (`provider.remove` once); `id-bob`/`id-dave` were never `ensure`d; `id-carol` was not started; each identity has at most one sandbox; a second pass issued only `inspect` calls | `… > reconciles the restored host onto fresh sandboxes, removes revoked identities and stays idempotent` |
| Timing recorded | **Passed** — backup 23.9–40.5 ms, restore 24.8–31.5 ms (assertions allow 0–5,000 ms to avoid flakiness) | backup + restore tests |
| Boundary: existing target / corrupt backup / tampered manifest / devices with plaintext | **Passed** — `RESTORE_TARGET_EXISTS` leaves the existing file untouched; a non-SQLite file is `RESTORE_BACKUP_CORRUPT`; a flipped byte with the manifest is `RESTORE_CHECKSUM_MISMATCH`; a tampered `devices.json` fails its manifest digest and creates neither target; a non-empty `outDir` is refused; plaintext token/secret-shaped devices fields are refused with `BACKUP_SECRET` | `GW-605 restore boundaries > refuses to restore over an existing database and leaves it untouched`, `… > rejects a corrupt or tampered backup and leaves no target behind`, `GW-605 backupController > refuses a non-empty output directory and leaves it untouched`, `… > refuses a devices.json that could carry a plaintext credential` |
| GW-402 / GW-604 steps are not faked | **Passed** — `RESTORE_PLAN` marks `inject-enrollment-bundle` as `pending-gw-402` and `connect-by-epoch` as `pending-gw-604`; `oci-image` inventory item is `pending-gw-401` | `GW-605 restore boundaries > labels the GW-402 and GW-604 restore steps as pending` |

### Suite results at this commit

| Check | Result |
|---|---|
| `vitest run companion/test/gateway/backup.test.ts companion/test/gateway/state-db.test.ts companion/test/gateway/reconcile.test.ts companion/test/gateway/provision.test.ts` | 4 files passed, **59 passed** (backup 9, state-db 17, reconcile 16, provision 17) |
| `tsc -p tsconfig.companion.build.json --noEmit` | clean |
| `oxlint --deny-warnings companion/src/gateway/backup.ts companion/test/gateway/backup.test.ts` | clean |

## What this does not prove

- **GW-401 (OCI image)** is not built. `manifest.context.ociImage` is `pending` and the inventory item is
  `pending-gw-401`; the image digest/config is a placeholder until the image exists.
- **GW-402 (enrollment-bundle injection)** is not built. Restoring state and creating an empty sandbox does not make a
  gateway that can authenticate: the bundle (derived psk, transport public key, host URL, browser auth) is not
  injected into the sandbox yet.
- **GW-604 (host-side epoch fencing)** is not built and leases are not wired. The drill proves only that the restored
  world discards/removes old sandboxes and does not adopt or trust them on one host. It does not prevent two hosts
  from both running a gateway for one identity. Cross-host active/standby remains disabled.
- **No real microsandbox, HostAgent or network** was exercised; the new-host provider was `FakeSandboxProvider`. The
  controller process/CLI that would call `backupController`/`restoreController` and drive the reconcile loop does not
  exist yet (the loop is driven in-process by tests).
- **No secret-store backup** is performed: only the opaque `credential_refs` references are backed up. Backing up and
  restoring the KMS/vault ciphertext and keys is the secret store's responsibility.
- **Off-host copy, scheduling and retention automation** are not implemented; the RPO target assumes an operator or
  external job copies each backup directory off the host.
- The state snapshot keeps the old host's `observed` rows until the first reconcile pass overwrites them; do not wire
  status or routing to a freshly restored database before one reconcile pass.
- Nothing here is evidence of production readiness (GW-604/GW-605/GW-701 remain open).

## Conclusion

GW-605 is **partially complete and not production-ready**, roughly 60% of the task as written:

- Done and drilled (Fake + SQLite layer): backup inventory and manifest, `backupController` / `restoreController`,
  secret-free backup verification, restore of all identities and desired state, post-restore reconciliation onto
  fresh sandboxes, revoke semantics preserved, old-provider isolation, timing, boundary refusals, runbook, RPO/RTO
  targets.
- Blocked on other tasks and not measured: OCI image digest/config (GW-401), enrollment-bundle injection (GW-402),
  connect-by-epoch and cross-host fencing (GW-604), plus the real sandbox/controller wiring and off-host backup copy.
  The end-to-end acceptance "restore a test identity and a browser can use it again" therefore cannot be claimed
  until those land.
