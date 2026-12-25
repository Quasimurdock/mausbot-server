#!/usr/bin/env node
// Boots the gateway image in a real msb sandbox (WHP or KVM), checks the image contents
// and the in-sandbox /healthz, and removes the sandbox afterwards.
//
//   node deploy/gateway/verify-image.mjs
//   node deploy/gateway/verify-image.mjs --image omb-gateway:0.1.0 --msb C:/Users/me/.msb/bin/msb.exe

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_IMAGE = "omb-gateway:0.1.0";

function parseArgs(argv) {
  const options = { image: DEFAULT_IMAGE, msb: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--image" || arg === "--msb") {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = argv[index];
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write("Usage: node deploy/gateway/verify-image.mjs [--image <ref>] [--msb <path>]\n");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function findMsb(explicit) {
  if (explicit) return explicit;
  if (process.env.OMB_MSB_PATH) return process.env.OMB_MSB_PATH;
  const binary = process.platform === "win32" ? "msb.exe" : "msb";
  const cached = join(homedir(), ".msb", "bin", binary);
  if (existsSync(cached)) return cached;
  return "msb";
}

function run(msbPath, args, { allowFailure = false, timeout = 120_000 } = {}) {
  const result = spawnSync(msbPath, args, { encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw new Error(`cannot run ${msbPath} ${args.join(" ")}: ${result.error.message}`);
  if (!allowFailure && result.status !== 0) {
    throw new Error(`msb ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function shell(msbPath, name, script, allowFailure = false) {
  return run(msbPath, ["exec", name, "--", "sh", "-c", script], { allowFailure }).stdout;
}

function fakeConfig() {
  const remoteStatic = Buffer.alloc(65);
  remoteStatic[0] = 0x04;
  return JSON.stringify({
    v: 1,
    identityId: "verify-identity",
    deviceId: "verify-device",
    hostUrl: "ws://127.0.0.1:1/v1/e2e",
    remoteStatic: remoteStatic.toString("base64url"),
    psk: Buffer.alloc(32).toString("base64url"),
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const msbPath = findMsb(options.msb);
  const imageInspect = run(msbPath, ["image", "inspect", options.image]).stdout;
  const name = `omb-gw-verify-${Date.now().toString(36)}`;
  const workDir = mkdtempSync(join(tmpdir(), "omb-gw-verify-"));
  const configPath = join(workDir, "gateway-config.json");
  writeFileSync(configPath, fakeConfig());
  const report = { image: options.image, sandbox: name };
  try {
    run(msbPath, [
      "create",
      options.image,
      "--name",
      name,
      "-e",
      "OMB_GATEWAY_CONFIG_FILE=/tmp/gateway-config.json",
      "--copy-file",
      `${configPath}:/tmp/gateway-config.json`,
    ]);

    report.node = shell(msbPath, name, "node --version");
    report.id = shell(msbPath, name, "id");
    report.uid = shell(msbPath, name, "id -u");
    report.runDir = shell(msbPath, name, "stat -c '%a %U %G' /run/omb-gateway");
    report.tmpDir = shell(msbPath, name, "stat -c '%a %U %G' /tmp");
    report.appFiles = Number(shell(msbPath, name, "find /app -type f | wc -l"));
    report.tsFiles = Number(shell(msbPath, name, "find /app -type f -name '*.ts' | wc -l"));
    report.forbiddenFiles = Number(
      shell(msbPath, name, "find / -xdev \\( -name devices.json -o -name v1.json -o -name vectors -o -name '*.test.ts' \\) 2>/dev/null | wc -l"),
    );
    report.pemBlockFiles = Number(shell(msbPath, name, "grep -rlE '^-----BEGIN [A-Z0-9 ]+-----' /app 2>/dev/null | wc -l"));
    report.appWritable = shell(msbPath, name, "touch /app/.verify-write 2>/dev/null; echo $?") === "0";

    run(msbPath, [
      "exec",
      "-d",
      name,
      "-e",
      "OMB_GATEWAY_CONFIG_FILE=/tmp/gateway-config.json",
      "--",
      "node",
      "/app/companion/src/gateway/main.ts",
    ]);
    const healthScript =
      "node -e \"fetch('http://127.0.0.1:8090/healthz').then(async r=>{console.log(r.status, JSON.stringify((await r.text()).trim()))},()=>process.exit(1))\"";
    let health = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(500);
      const probe = run(msbPath, ["exec", name, "--", "sh", "-c", healthScript], { allowFailure: true });
      if (probe.status === 0 && probe.stdout.startsWith("200")) {
        health = probe.stdout;
        break;
      }
    }
    report.healthz = health;
    report.readyz = run(
      msbPath,
      [
        "exec",
        name,
        "--",
        "sh",
        "-c",
        "node -e \"fetch('http://127.0.0.1:8090/readyz').then(async r=>console.log(r.status, JSON.stringify((await r.text()).trim())))\"",
      ],
      { allowFailure: true },
    ).stdout;
    report.edge = run(
      msbPath,
      [
        "exec",
        name,
        "--",
        "sh",
        "-c",
        "node -e \"fetch('http://127.0.0.1:8080/').then(async r=>console.log(r.status))\"",
      ],
      { allowFailure: true },
    ).stdout;
    report.gatewayProcess = shell(msbPath, name, "ps | grep 'gateway/main.ts' | grep -v grep");
    report.imageDigest = /^Digest:\s+(\S+)/m.exec(imageInspect)?.[1] ?? null;
    report.imageSize = /^Size:\s+(.+)$/m.exec(imageInspect)?.[1]?.trim() ?? null;

    const failures = [];
    if (!report.node.startsWith("v24.")) failures.push(`node is ${report.node}, expected v24.x`);
    if (report.uid === "0") failures.push("process runs as root");
    if (report.runDir !== "700 node node") failures.push(`/run/omb-gateway is ${report.runDir}`);
    if (report.tmpDir !== "1777 root root") failures.push(`/tmp is ${report.tmpDir}`);
    if (report.forbiddenFiles !== 0) failures.push(`${report.forbiddenFiles} forbidden files found`);
    if (report.pemBlockFiles !== 0) failures.push(`${report.pemBlockFiles} PEM block files found`);
    if (report.appWritable) failures.push("/app is writable by the gateway user");
    if (report.healthz === null) failures.push("/healthz did not answer 200");
    report.ok = failures.length === 0;
    if (failures.length > 0) report.failures = failures;
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  } finally {
    run(msbPath, ["stop", name], { allowFailure: true });
    run(msbPath, ["remove", name], { allowFailure: true });
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();