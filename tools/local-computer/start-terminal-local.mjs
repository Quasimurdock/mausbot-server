import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Windows-only helper for the local-computer patch in server/desktop-computer.ts.
// It starts the embedded CUA driver host shipped with the OpenMausBot desktop
// app without opening the desktop app, writes the resulting grant, and then
// runs the normal terminal server. The desktop app must be installed but does
// not need to be running.
//
// Override any path with the corresponding environment variable:
//   OMB_CLI                     installed openmausbot CLI (cli.js)
//   OMB_DATA_DIR                MausBot data directory
//   OMB_LOCAL_COMPUTER_DIR      directory for the grant file
//   OMB_LOCAL_COMPUTER_GRANT_FILE
//   OMB_DESKTOP_RESOURCES       installed desktop app's resources directory
//   OMB_PORT                    server port (default 8799)

const home = homedir();
const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
const cli = resolve(process.env.OMB_CLI ?? join(appData, "npm", "node_modules", "openmausbot", "cli.js"));
const dataDir = resolve(process.env.OMB_DATA_DIR ?? join(home, ".openmausbot"));
const serverRoot = resolve(process.env.OMB_LOCAL_COMPUTER_DIR ?? join(home, ".openmausbot-server"));
const grantFile = resolve(process.env.OMB_LOCAL_COMPUTER_GRANT_FILE ?? join(serverRoot, "local-computer-grant.json"));
const resources = resolve(process.env.OMB_DESKTOP_RESOURCES ?? join(localAppData, "Programs", "openmausbot", "resources"));
const driver = join(resources, "cua-driver.exe");
const backgroundDriver = join(resources, "cua-driver-background.exe");
const sdkPath = join(resources, "cua-sdk", "cua-sdk.mjs");
const sdkLibrary = join(resources, "cua-sdk", "native", "cua_driver_sdk.dll");
const port = process.env.OMB_PORT ?? "8799";

for (const file of [cli, driver, backgroundDriver, sdkPath, sdkLibrary]) {
  try {
    accessSync(file, constants.R_OK);
  } catch {
    throw new Error(`Required file is missing: ${file}. Set the matching OMB_* environment variable.`);
  }
}

process.env.OPENMAUSBOT_CUA_SDK_LIBRARY = sdkLibrary;
process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED ??= "false";
process.env.CUA_DRIVER_RS_UPDATE_CHECK ??= "false";

mkdirSync(dirname(grantFile), { recursive: true });

let child = null;
let host = null;
let stopping = false;
let controller = null;

async function shutdown(code, reason) {
  if (stopping) return;
  stopping = true;
  if (reason) console.error(`[local-computer] stopping: ${reason}`);
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {}
  try {
    controller?.abort();
  } catch {}
  try {
    await host?.stop();
  } catch (error) {
    console.error(`[local-computer] host stop failed: ${error?.message ?? error}`);
  }
  try {
    host?.uniffiDestroy?.();
  } catch {}
  try {
    rmSync(grantFile, { force: true });
  } catch {}
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(130, "SIGINT"));
process.on("SIGTERM", () => void shutdown(143, "SIGTERM"));

try {
  const sdk = await import(pathToFileURL(sdkPath).href);
  const socketPath = `\\\\.\\pipe\\cua-omb-${process.pid}`;
  host = sdk.EmbeddedCuaDriverHost.withOptions({
    binaryPath: backgroundDriver,
    hostBundleId: "com.openmausbot.app",
    socketPath,
    approveCapabilityManifest: false,
    approveSessionPolicy: false,
    dangerouslyBypassApprovals: false,
    environment: [],
    inheritStderr: true,
    noOverlay: false,
    captureStderr: false,
  });
  controller = new AbortController();
  const started = await host.start({ signal: controller.signal });
  const connection = {
    mode: "embedded",
    socketPath: started.socketPath,
    mcpCommand: driver,
    mcpArgs: ["mcp", "--embedded", "--socket", started.socketPath],
    mcpEnv: {
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      CUA_DRIVER_EMBEDDED: "1",
      CUA_DRIVER_HOST_BUNDLE_ID: "com.openmausbot.app",
    },
  };
  const temporary = `${grantFile}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(connection), { mode: 0o600 });
  renameSync(temporary, grantFile);
  console.error(`[local-computer] driver host ready on ${started.socketPath}; grant written`);

  child = spawn(
    process.execPath,
    ["--no-warnings", cli, "serve", "--tailscale", "--port", port, "--data-dir", dataDir, "--no-pair"],
    {
      env: { ...process.env, OMB_LOCAL_COMPUTER_GRANT_FILE: grantFile },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  child.once("exit", (code, signal) => {
    console.error(`[local-computer] server exited code=${code ?? "none"} signal=${signal ?? "none"}`);
    void shutdown(code ?? 1, "server exited");
  });
  child.once("error", (error) => {
    console.error(`[local-computer] server spawn failed: ${error?.message ?? error}`);
    void shutdown(1, "server spawn failed");
  });

  void host.waitForExit(started.generation).then(
    (exit) => {
      console.error(`[local-computer] driver host exited code=${exit?.code ?? "none"}`);
      if (!stopping) void shutdown(1, "driver host exited");
    },
    (error) => {
      console.error(`[local-computer] driver host watch failed: ${error?.message ?? error}`);
      if (!stopping) void shutdown(1, "driver host watch failed");
    },
  );
} catch (error) {
  console.error(`[local-computer] startup failed: ${error?.stack ?? error}`);
  void shutdown(1, "startup failed");
}
