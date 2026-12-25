# Fork releases

This fork (`Quasimurdock/mausbot-server`, branch `local`) ships its own Windows
builds. `electron-builder.yml` and `server/update-check.ts` name this fork, so
an installed build never contacts the upstream repository for updates.

## Versions

Fork versions are plain `X.Y.Z`: electron-updater skips prerelease tags. A fork
release must be newer than the upstream release it is based on and than the
previous fork release, so after upstream `0.1.216` the next fork release is
`0.1.217`. On every bump run

    node scripts/record-data-format.mjs --published <last record>

with the `published` entry the previous `server/data-format-released.json`
names, so `server/data-format.test.ts` sees the new version.

## Following an upstream release

Upstream publishes `vX.Y.Z` on `milind-soni/OpenMausBot`; its `channels` branch
moves only 48 hours later. This fork has no `channels` branch, so the stable
channel answers 404 and both channels follow this fork's latest release.

1. Check the newest upstream release:
   `gh api repos/milind-soni/OpenMausBot/releases/latest --jq .tag_name`.
   The upstream tag named in the newest fork release notes is the one already
   merged.
2. `git fetch upstream --tags` (remote `https://github.com/milind-soni/OpenMausBot.git`)
   and merge `upstream/main` into `local`. Re-run
   `docs/verification/context-compaction.md` after a merge that touches
   `server/host/`, `server/config.ts` or `server/index.ts`.
3. Bump `package.json` to one patch above `max(upstream, fork)` and update the
   data-format record.
4. Build on Windows:

       pnpm build && pnpm build:server && pnpm build:companion && pnpm build:updater
       pnpm exec electron-builder --win --publish never

   A populated `dist-native/` (browser, CUA, cloudflared, duckdb,
   android-platform-tools) skips their download steps.
5. Publish a GitHub release `v<version>` on `Quasimurdock/mausbot-server` with
   `OpenMausBot-<version>-setup.exe`, its `.blockmap`, `latest.yml` and the
   zip, all from one build. `latest.yml` pins the installer's sha512; never
   edit or reuse one.
6. Installed apps see it on the next hourly check or **Check for updates**.

Upstream's `release.yml` and `package-win.yml` are not used here: they publish
to upstream repositories, assert `owner: milind-soni`, and need upstream's
signing secrets.