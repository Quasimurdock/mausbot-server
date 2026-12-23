# Local-computer grant patch

This is an **unofficial** fork of OpenMausBot. The `local` branch tracks upstream
`main` and adds a local patch. At this sync it sits on upstream `main`
`1415e3151` (which includes OpenMausBot v0.1.215, tag `v0.1.215`, commit
`1511bc0376b3e11d99073f67c7574ce36cd74820`, plus 95 later commits). `main`
follows upstream and does not contain the patch. This is not maintained or
endorsed by the upstream project. The upstream license and notices are
preserved.

## Branch layout and upstream updates

- `main` is the upstream `main` branch (fast-forwardable from
  `milind-soni/OpenMausBot`).
- `local` is upstream `main` plus this patch and is the default branch of this
  fork. It merges upstream `main`; the local patch remains a separate commit.

To take upstream updates, sync `main` from upstream first (GitHub's **Sync
fork**, or `git fetch upstream && git merge --ff-only upstream/main`), then
merge `main` into `local`. If upstream changed the grant handshake or the CUA
paths, adjust and re-test the patch as described below.

## What the patch changes

Upstream only accepts "This computer" for a server process launched by the
OpenMausBot desktop app. The desktop app supplies the driver connection to that
one child over Electron's private utility-process port. A standalone
`openmausbot serve` process therefore refuses to use the local computer.

The patch adds an opt-in out-of-band path:

- `server/desktop-computer.ts` now also accepts the same grant from
  `OMB_LOCAL_COMPUTER_GRANT` (a JSON value) or
  `OMB_LOCAL_COMPUTER_GRANT_FILE` (a JSON file). Without either variable, the
  upstream behavior is unchanged: only the desktop app's private message grants
  this computer.
- `tools/local-computer/start-terminal-local.mjs` starts the embedded CUA driver
  host from the installed desktop app's `resources` directory headlessly, writes
  the live connection to a grant file, and then starts the terminal server with
  `OMB_LOCAL_COMPUTER_GRANT_FILE` pointing at it.
- `tools/local-computer/start-terminal.ps1` is an example Windows logon
  launcher that runs the wrapper and keeps its log next to the MausBot data
  directory.

The desktop app does **not** need to be running, but its installed resources
(`cua-driver.exe`, `cua-driver-background.exe`, `cua-sdk`) must exist. The
wrapper is Windows-only and expects a working Node.js 24+ installation.

## Security warning

This deliberately bypasses a boundary that upstream designed to stop a server
the desktop app did not launch from controlling the host. Once enabled, **any
admin device paired with this server (including a phone) can ask bots to read or
write files and control the screen and apps on this PC**, subject to the bot's
approval mode. Keep Tailscale/remote access and paired devices tightly
controlled. The screen must be unlocked for screen/app control. Do not enable
this on a shared or untrusted machine.

## Build and run

Use the upstream build flow:

```sh
pnpm install --frozen-lockfile
pnpm build:server
pnpm exec vite build
node scripts/build-npm-package.mjs
```

Install the resulting package (or point `OMB_CLI` at its `cli.js`). Then, on
Windows, with the OpenMausBot desktop app installed:

```powershell
node .\tools\local-computer\start-terminal-local.mjs
```

The wrapper passes `serve --tailscale --port 8799 --data-dir
~/.openmausbot --no-pair`. Set `OMB_PORT`, `OMB_DATA_DIR`, `OMB_CLI`,
`OMB_DESKTOP_RESOURCES`, `OMB_LOCAL_COMPUTER_DIR` or
`OMB_LOCAL_COMPUTER_GRANT_FILE` to override those defaults.

For a logon service, set the Task Scheduler action to run
`tools\local-computer\start-terminal.ps1` with PowerShell. Do not run the
desktop app at the same time: it also starts a server on port 8799.

## Verify

While the wrapper is running:

```powershell
Invoke-RestMethod http://127.0.0.1:8799/api/computers/bots | ConvertTo-Json -Depth 6
```

A bot that can use the host should show `"autoKind": "local"` and
`"state": "ready"`. The log should contain
`[local-computer] desktop grant injected` from the server and
`[local-computer] driver host ready` from the wrapper.

## Rollback

Unset `OMB_LOCAL_COMPUTER_GRANT`/`OMB_LOCAL_COMPUTER_GRANT_FILE` and start the
server directly with `openmausbot serve ...`; the upstream grant behavior
applies. To remove the patch from source, delete the two grant-injection
changes in `server/desktop-computer.ts` and the `tools/local-computer/`
directory.

## Updates

Upstream source updates should be merged carefully: upstream may change the
desktop grant handshake, CUA SDK paths, or the server's computer-selection
policy. Re-run the verification above after rebuilding.
