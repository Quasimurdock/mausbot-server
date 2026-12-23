$ErrorActionPreference = 'Continue'

# Run this file from a Windows Task Scheduler entry at logon. See
# LOCAL-COMPUTER-PATCH.md for prerequisites and close-to-default setup.
$node = (Get-Command node -ErrorAction Stop).Source
$wrapper = Join-Path $PSScriptRoot 'start-terminal-local.mjs'
$dataDir = if ($env:OMB_DATA_DIR) { $env:OMB_DATA_DIR } else { Join-Path $HOME '.openmausbot' }
$logDir = Join-Path $dataDir 'logs'
$log = Join-Path $logDir 'terminal-server.log'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# Keep the log bounded: rotate once it passes 5 MB.
if (Test-Path $log) {
    $current = Get-Item $log
    if ($current.Length -gt 5MB) {
        Move-Item -Path $log -Destination "$log.1" -Force -ErrorAction SilentlyContinue
    }
}

$env:NO_COLOR = '1'
$env:NODE_NO_WARNINGS = '1'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

& $node --no-warnings $wrapper *>> $log
exit $LASTEXITCODE
