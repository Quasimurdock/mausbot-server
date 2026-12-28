> [!IMPORTANT]
> **Unofficial fork.** `local` is the maintained branch: upstream `main` at `1aa6f5fc` (OpenMausBot 0.1.223)
> plus the changes listed below. `main` is an unmodified but older mirror of upstream and carries none of
> them. Fork builds are versioned `0.1.224` and published from this repository. This fork is not maintained or
> endorsed by the upstream project; the upstream licence and notices are retained.

This repository is an unofficial fork of [OpenMausBot](https://github.com/milind-soni/OpenMausBot): an open-source, local-first app that runs a team of AI bots (Claude, Codex, or another ACP / OpenAI-compatible engine) in a chat app, each bot with its own personality, model, computer and connected apps. Everything upstream is documented in the [upstream README](https://github.com/milind-soni/OpenMausBot#readme).

## Fork changes relative to upstream

Upstream behaviour is unchanged unless a section says otherwise. Commits are written in English (see
`AGENTS.md`).

### Context management 2.0

Adds a layered context-management system on top of the existing compaction. Configuration lives in
`config.json` → `context.manage`: omitted keys take the defaults, unknown keys are rejected, and
`enabled: false` restores stock behaviour for turns, compaction and the composer panel. Implementation and
tests are in `server/context-management/`; the full contract is in
[`docs/verification/context-compaction.md`](docs/verification/context-compaction.md).

- **Cost control before a turn.** Older `role: "tool"` results are replaced by a short placeholder once the
  request reaches 40% of the model's window: the newest six stay (three past 65%, one past 80%), as does
  everything after the newest user message and results of 400 bytes or less. Budget reminders are issued
  at 16,384 tokens left (soft) and 6,144 tokens left (hard).
- **Session continuity.** From 40% of the window the `Goal` / `Next step` line of the thread's session note
  is pinned near the end of the request (400-character cap). When the model calls the external
  `new_context` tool, the next compaction starts a new window seeded from the session note and records it
  in `<thread>.windows.json`. A fold that fails to shrink the context pauses automatic compaction for ten
  minutes (`context-thrash.json`). `memory/sessions/` is excluded from memory recall.
- **Model selection and accounting.** `summaryModel` names the engine and model that write compaction
  summaries (60-second timeout with a labelled fallback); `notesModel` names the engine and model used by
  the external background session-note writer, with `null` following `summaryModel`. Both are chosen in
  Settings → AI → Context management. Summary calls are booked as their own usage rows
  (`helper:compaction`, shown as "Context summary").
- **Interface.** The composer's context popover shows the window badge, a three-tick usage scale with a
  hover hint, next-line / fold / memory / new-window / cooldown rows and a session-note dialog. Settings →
  AI → Context management holds the enable switch, the summary and session-notes model pickers, readiness
  status and a usage-history link. The section is reachable from simple-mode search.

### Context windows for custom models

Providers that do not declare a context window can be given one in `<data dir>/model-windows.json`.
`server/model-context-window.ts` reads the file directly: keys are exact model ids or globs (`glm-*`),
an exact id beats a glob, longer patterns beat shorter ones, matching is case-insensitive, and the file is
re-read when its timestamp or size changes. A missing or malformed file simply supplies no rules; built-in
windows still apply. No bundle patching is involved.

### "This computer" for headless servers

Upstream grants the local computer only to a server process launched by the desktop app. This fork adds an
opt-in out-of-band grant: `server/desktop-computer.ts` also accepts a JSON grant from
`OMB_LOCAL_COMPUTER_GRANT` or `OMB_LOCAL_COMPUTER_GRANT_FILE`. `tools/local-computer/start-terminal-local.mjs`
(and `start-terminal.ps1`) starts the embedded driver host headlessly and launches the terminal server
with that file. With neither variable set, behaviour is upstream's. Read
[`LOCAL-COMPUTER-PATCH.md`](LOCAL-COMPUTER-PATCH.md) before enabling it.

### Shell and HTTP before the browser

Public data, documentation, releases and API results go through a shell command or a direct HTTP request, not a browser (`server/surface.ts`, `server/system-prompt.ts`, `server/runtime/envelope.ts`, `server/browser/prompt.ts`, `server/browser-engine.ts`); the built-in browser stays for pages that need a sign-in, rendering or interaction. The built-in browser server no longer sits in the core tool window (`CORE_BUILT_INS` in `server/drivers/chat-mcp-tools.ts`): when the configured tool list exceeds 128 tools it moves to tool search and configured MCP servers (shell, codex, ...) keep their place. The local computer prompt also asks for one shell command instead of a run of `list_files`, `read_file` or `write_file` calls when the work spans several files or is a pattern search.

### Web gateway micro-sandboxes

Adds a web gateway that runs each browser session in its own micro VM instead of on the shared host. The
gateway is a separate companion process (`companion/src/gateway/`, tests in `companion/test/gateway/`); the
design and the enforcement protocol are in
[`docs/adr/web-gateway-microsandbox.md`](docs/adr/web-gateway-microsandbox.md), and one verification note per
task sits in `docs/verification/web-gateway-*.md`.

- **Sandbox lifecycle** — reproducible OCI image (`deploy/gateway/Dockerfile`, `build-image.mjs`,
  `verify-image.mjs`), provisioning, single-host reconcile, backup and restore, and per-sandbox resource
  limits that keep one busy sandbox from starving the others.
- **Trust and fencing** — enrollment-bundle injection, host-side epoch fencing carried as `payload1.gw`
  (Ed25519, still accepted by builds that do not send it), revocation, redacted logging and a lifecycle
  audit trail.
- **Transport** — a WebRTC data-channel carrier with a WebSocket-only fallback. The carrier is off by
  default and the gateway's `/healthz`, `/readyz` and `/metrics` endpoints bind to loopback.
- **Rollout** — the image, `msb` and driver builds are pinned in
  [`deploy/gateway/versions.json`](deploy/gateway/versions.json); upgrades go canary-first and roll back on a
  failing batch, and a circuit breaker stops the rollout.

It needs a hypervisor: KVM (or nested virtualisation) on Linux, Windows Hypervisor Platform or WSL2 on
Windows. Nothing in the desktop app's normal start path launches it, so upstream behaviour is unchanged until
it is deployed deliberately.

### Fork release channel

`electron-builder.yml` publishes Windows installers to `Quasimurdock/mausbot-server`, and
`server/update-check.ts` checks the same repository, so installed builds never contact upstream for
updates. Fork versions are plain `X.Y.Z` and must exceed both the upstream release they are based on and
the previous fork release; this branch is `0.1.224` on upstream `0.1.223`. The release and upstream-merge
procedure is in [`FORK-RELEASES.md`](FORK-RELEASES.md).

## Install

Windows x64 builds are on the [fork releases](https://github.com/Quasimurdock/mausbot-server/releases) page. The installer is per-user (`%LOCALAPPDATA%\Programs\OpenMausBot`), not code-signed yet (SmartScreen: **More info → Run anyway**), and installed builds update from this repository only.

For macOS and Linux builds, the server/CLI install, and everything about the app itself, see the [upstream README](https://github.com/milind-soni/OpenMausBot#readme) and [`docs/`](docs).

## Run from source

Node 24+ and pnpm, plus one engine CLI (`claude` or `codex`, installed and logged in):

```sh
git clone https://github.com/Quasimurdock/mausbot-server && cd mausbot-server
git switch local
pnpm install

pnpm dev:server    # harness server → 127.0.0.1:8799
pnpm dev           # app → http://127.0.0.1:5199
pnpm dev:desktop   # Electron shell; keep the two commands above running
```

Building and publishing a fork release is described in [`FORK-RELEASES.md`](FORK-RELEASES.md).

## License

[Apache License 2.0](LICENSE) © 2026 Supamaus Software Private Limited and OpenMausBot contributors,
except `enterprise/`, which is source-available under its
[own license](enterprise/LICENSE); delete that folder and what remains is the
open-source edition. Details, including how contributions are signed off, are
in [LICENSING.md](LICENSING.md).

Packaged Cua Driver components retain their upstream MIT, SIL OFL 1.1, MPL-2.0, and other dependency terms;
the corresponding notices, license texts, source locations, and SBOM are in
[`third_party/cua-driver/`](third_party/cua-driver/) and ship beside the native runtime.

The bot avatar engine and avatar designs come from
[Open Bot Avatar](https://github.com/DominikScholz/open-bot-avatar), Copyright (c) 2026 Dominik Scholz,
used under the MIT License; its license and our changes are in
[`packages/phone-protocol/src/open-bot-avatar/`](packages/phone-protocol/src/open-bot-avatar/).

OpenMausBot is an independent, open-source project inspired by Grok Bot. It is
not affiliated with, endorsed by, or associated with xAI; "Grok" is a trademark
of its respective owner.
