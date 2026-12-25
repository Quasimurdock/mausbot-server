// GW-402 live check: inject a fake enrollment bundle into a real `omb-gateway:0.1.0` sandbox, start the gateway,
// prove the bundle never appears in argv/env/logs, and prove a stop/start needs a fresh injection.
// Opt-in: OMB_SANDBOX_INTEGRATION=1 OMB_MSB_PATH=C:/Users/<you>/.msb/bin/msb.exe node node_modules/vitest/vitest.mjs run companion/test/gateway/sandbox/inject.live.test.ts
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  GATEWAY_CONFIG_PATH,
  injectEnrollmentBundle,
  startGatewayInSandbox,
  type EnrollmentBundle,
} from "../../../src/gateway/inject.ts";
import { msbRunner, type CommandResult, type CommandRunner } from "../../../src/gateway/microsandbox.ts";
import { IDENTITY_LABEL } from "../../../src/gateway/sandbox.ts";

const RUN = process.env.OMB_SANDBOX_INTEGRATION === "1";
const MSB = process.env.OMB_MSB_PATH ?? "msb";
const IMAGE = process.env.OMB_GATEWAY_TEST_IMAGE ?? "omb-gateway:0.1.0";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PROCESS_PROBE = [
  "const fs=require('fs');",
  "const out=[];",
  "for(const name of fs.readdirSync('/proc')){",
  "if(!/^\\d+$/.test(name))continue;",
  "try{",
  "const cmd=fs.readFileSync('/proc/'+name+'/cmdline','utf8').split('\\0').filter(Boolean);",
  "if(!cmd.some((a)=>a.endsWith('/gateway/main.ts')))continue;",
  "const status=fs.readFileSync('/proc/'+name+'/status','utf8');",
  "const m=/^Uid:\\s+(\\d+)/m.exec(status);",
  "const env=fs.readFileSync('/proc/'+name+'/environ','utf8').split('\\0').filter(Boolean);",
  "out.push({pid:Number(name),uid:m?Number(m[1]):null,cmd,env});",
  "}catch(e){out.push({pid:Number(name),error:String((e&&e.code)||e)})}",
  "}",
  "console.log(JSON.stringify(out));",
].join("");

const HEALTH_SCRIPT =
  "fetch('http://127.0.0.1:8090/healthz').then(async r=>{console.log(r.status+' '+JSON.stringify((await r.text()).trim()))},()=>process.exit(1))";
const READY_SCRIPT = "fetch('http://127.0.0.1:8090/readyz').then(async r=>{console.log(r.status+' '+(await r.text()).trim())})";
const EDGE_SCRIPT = "fetch('http://127.0.0.1:8080/').then(async r=>{console.log(r.status)},()=>process.exit(1))";

function fakeBundle(identityId: string): EnrollmentBundle {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const remoteStatic = new Uint8Array(spki.subarray(spki.length - 65));
  return {
    v: 1,
    identityId,
    deviceId: `dev-${identityId}`,
    hostUrl: "ws://127.0.0.1:1/v1/e2e",
    remoteStatic: Buffer.from(remoteStatic).toString("base64url"),
    psk: randomBytes(32).toString("base64url"),
    app: "web-gateway/0.1.0",
    token: `omb_gw402_live_fake_token_${randomBytes(8).toString("hex")}`,
  };
}

function forbiddenForms(bundle: EnrollmentBundle): string[] {
  const pskText = String(bundle.psk);
  const pskBytes = Buffer.from(pskText, "base64url");
  const remoteText = String(bundle.remoteStatic);
  const remoteBytes = Buffer.from(remoteText, "base64url");
  const tokenText = String(bundle.token ?? "");
  return [
    pskText,
    pskBytes.toString("base64"),
    pskBytes.toString("hex"),
    Buffer.from(pskText, "utf8").toString("hex"),
    remoteText,
    remoteBytes.toString("hex"),
    tokenText,
    Buffer.from(tokenText, "utf8").toString("hex"),
    "omb_",
  ];
}

function secretFree(text: string, bundle: EnrollmentBundle): boolean {
  return forbiddenForms(bundle).every((form) => form.length === 0 || !text.includes(form));
}

function firstLine(text: string): string {
  return (text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).pop() ?? "").slice(0, 300);
}

async function must(runner: CommandRunner, argv: string[], timeoutMs = 60_000): Promise<CommandResult> {
  const result = await runner.run(argv, timeoutMs);
  if (result.code !== 0) {
    throw new Error(`msb ${argv[0]} failed (${result.code}): ${firstLine(result.stderr || result.stdout)}`);
  }
  return result;
}

async function optional(runner: CommandRunner, argv: string[], timeoutMs = 30_000): Promise<CommandResult> {
  return runner.run(argv, timeoutMs);
}

async function pollHealth(runner: CommandRunner, name: string, attempts = 40): Promise<string | null> {
  for (let index = 0; index < attempts; index += 1) {
    await sleep(300);
    const result = await optional(runner, ["exec", name, "--", "node", "-e", HEALTH_SCRIPT], 15_000);
    if (result.code === 0) {
      const line = firstLine(result.stdout);
      if (line.startsWith("200")) return line;
    }
  }
  return null;
}

async function pollInspect(runner: CommandRunner, name: string, status: string, attempts = 30): Promise<string> {
  let last = "missing";
  for (let index = 0; index < attempts; index += 1) {
    const result = await optional(runner, ["inspect", name, "--format", "json"], 15_000);
    if (result.code === 0) {
      const parsed = JSON.parse(result.stdout) as { status?: string };
      last = parsed.status ?? "missing";
      if (last === status) return last;
    }
    await sleep(250);
  }
  return last;
}

describe.runIf(RUN)("enrollment injection on the real microsandbox runtime (GW-402)", () => {
  it(
    "injects a fake bundle via file copy, starts the gateway, survives a restart only by re-injection, and leaks nothing",
    async () => {
      const runner = msbRunner(MSB);
      const identityId = `live-gw402-${randomUUID().slice(0, 8)}`;
      const name = `gw402-live-${randomUUID().slice(0, 8)}`;
      const bundle = fakeBundle(identityId);
      const forbidden = forbiddenForms(bundle);
      const evidence: Record<string, unknown> = { sandbox: name, identityId };

      try {
        await must(runner, ["create", IMAGE, "--name", name, "--label", `${IDENTITY_LABEL}=${identityId}`], 120_000);
        const createdInspect = JSON.stringify(JSON.parse((await must(runner, ["inspect", name, "--format", "json"], 30_000)).stdout));
        expect(secretFree(createdInspect, bundle)).toBe(true);
        const runDir = (await must(runner, ["exec", name, "--", "stat", "-c", "%a %u %g %U %G", "/run/omb-gateway"], 30_000)).stdout.trim();
        evidence.runDir = runDir;
        expect(runDir).toBe("700 1000 1000 node node");
        evidence.node = (await must(runner, ["exec", name, "--", "node", "--version"], 30_000)).stdout.trim();
        evidence.id = (await must(runner, ["exec", name, "--", "id"], 30_000)).stdout.trim();
        expect((await optional(runner, ["exec", name, "--", "stat", "-c", "%a", GATEWAY_CONFIG_PATH], 30_000)).code).not.toBe(0);

        // 1. Controller-side injection: host temp file -> msb copy -> root chown/chmod -> host temp removed.
        const injection = await injectEnrollmentBundle({ runner, sandboxName: name, bundle });
        evidence.injectionCommands = injection.commands;
        evidence.tempRemoved = !existsSync(injection.tempDirectory);
        expect(evidence.tempRemoved).toBe(true);
        expect(secretFree(JSON.stringify(injection.commands), bundle)).toBe(true);
        const injectedStat = (await must(runner, ["exec", name, "--", "stat", "-c", "%a %u %g %U %G", GATEWAY_CONFIG_PATH], 30_000)).stdout.trim();
        evidence.injectedStat = injectedStat;
        expect(injectedStat).toBe("600 1000 1000 node node");

        // Unprivileged user cannot read the config file before the gateway consumes it.
        const nobodyRead = await optional(runner, ["exec", "-u", "65534", name, "--", "cat", GATEWAY_CONFIG_PATH], 30_000);
        evidence.nobodyRead = { code: nobodyRead.code, stderr: firstLine(nobodyRead.stderr) };
        expect(nobodyRead.code).not.toBe(0);
        expect(nobodyRead.stdout).not.toContain(String(bundle.psk));
        expect(firstLine(nobodyRead.stderr)).toContain("Permission denied");
        expect(secretFree(JSON.stringify(nobodyRead), bundle)).toBe(true);

        const beforeStartInspect = JSON.stringify(JSON.parse((await must(runner, ["inspect", name, "--format", "json"], 30_000)).stdout));
        expect(secretFree(beforeStartInspect, bundle)).toBe(true);

        // 2. Start the gateway detached. Only the config path is in the environment.
        const started = await startGatewayInSandbox({ runner, sandboxName: name });
        evidence.startCommands = started.commands;
        evidence.jobId = started.jobId;
        expect(secretFree(JSON.stringify(started.commands), bundle)).toBe(true);
        expect(started.jobId).toMatch(/^job_/);
        const healthz = await pollHealth(runner, name);
        evidence.healthz = healthz;
        expect(healthz).toBe('200 "ok"');
        const readyz = firstLine((await must(runner, ["exec", name, "--", "node", "-e", READY_SCRIPT], 30_000)).stdout);
        evidence.readyz = readyz;
        expect(readyz.startsWith("503 ")).toBe(true);
        expect(readyz).toContain('"state":"backoff"');
        const edge = firstLine((await must(runner, ["exec", name, "--", "node", "-e", EDGE_SCRIPT], 30_000)).stdout);
        evidence.edgeStatus = edge;
        expect(edge).toBe("503");

        // 3. The gateway read and unlinked its config; it runs as uid 1000 with only the file path in env.
        await sleep(300);
        const postReadStat = await optional(runner, ["exec", name, "--", "stat", "-c", "%a", GATEWAY_CONFIG_PATH], 30_000);
        evidence.configAfterRead = postReadStat.code === 0 ? `still-present ${postReadStat.stdout.trim()}` : "absent";
        expect(postReadStat.code).not.toBe(0);
        const processes = JSON.parse(
          (await must(runner, ["exec", name, "--", "node", "-e", PROCESS_PROBE], 30_000)).stdout,
        ) as Array<{ pid: number; uid: number | null; cmd: string[]; env: string[] }>;
        evidence.processes = processes;
        expect(processes).toHaveLength(1);
        expect(processes[0]).toMatchObject({ uid: 1000, cmd: ["node", "/app/companion/src/gateway/main.ts"] });
        expect(processes[0].env).toContain(`OMB_GATEWAY_CONFIG_FILE=${GATEWAY_CONFIG_PATH}`);
        expect(secretFree(JSON.stringify(processes), bundle)).toBe(true);
        const ps = (await must(runner, ["exec", name, "--", "ps"], 30_000)).stdout;
        const psLine = ps.split(/\r?\n/).find((line) => line.includes("gateway/main.ts")) ?? "";
        evidence.psLine = psLine.trim();
        expect(psLine).toContain("node");
        expect(psLine).toContain("/app/companion/src/gateway/main.ts");
        expect(secretFree(ps, bundle)).toBe(true);

        const jobs = JSON.parse((await must(runner, ["jobs", name, "--format", "json"], 30_000)).stdout) as {
          items: Array<{ state: string; command: string[] }>;
        };
        const running = jobs.items.filter((item) => item.state === "running");
        evidence.jobs = running;
        expect(running).toHaveLength(1);
        expect(running[0].command).toEqual(["node", "/app/companion/src/gateway/main.ts"]);
        expect(secretFree(JSON.stringify(jobs), bundle)).toBe(true);

        // 4. Logs and host-side inspect carry no secret in any encoding.
        const logs = (await must(runner, ["logs", name, "--tail", "500", "--no-color"], 30_000)).stdout;
        evidence.logBytes = logs.length;
        evidence.logHasGatewayStarted = logs.includes('"event":"gateway_started"');
        evidence.logHasBackoff = logs.includes('"state":"backoff"');
        evidence.logLeaks = forbidden.filter((form) => form.length > 0 && logs.includes(form));
        expect(evidence.logHasGatewayStarted).toBe(true);
        expect(evidence.logHasBackoff).toBe(true);
        expect(evidence.logLeaks).toEqual([]);
        expect(logs).not.toContain('"psk"');
        expect(logs).not.toContain("remoteStatic");
        const afterInspect = JSON.stringify(JSON.parse((await must(runner, ["inspect", name, "--format", "json"], 30_000)).stdout));
        expect(secretFree(afterInspect, bundle)).toBe(true);
        const argvText = JSON.stringify([injection.commands, started.commands]);
        evidence.hostArgvLeaks = forbidden.filter((form) => form.length > 0 && argvText.includes(form));
        expect(evidence.hostArgvLeaks).toEqual([]);

        // 5. Stop -> start: the disk has no config, nothing self-starts, and a fresh injection is required.
        await must(runner, ["stop", name], 60_000);
        await must(runner, ["start", name], 60_000);
        evidence.inspectAfterRestart = await pollInspect(runner, name, "Running");
        expect(evidence.inspectAfterRestart).toBe("Running");
        const afterRestartStat = await optional(runner, ["exec", name, "--", "stat", "-c", "%a", GATEWAY_CONFIG_PATH], 30_000);
        evidence.configAfterRestart = afterRestartStat.code === 0 ? "present" : "absent";
        expect(afterRestartStat.code).not.toBe(0);
        const afterRestartJobs = JSON.parse((await must(runner, ["jobs", name, "--format", "json"], 30_000)).stdout) as {
          items: unknown[];
        };
        evidence.jobsAfterRestart = afterRestartJobs.items.length;
        expect(afterRestartJobs.items).toHaveLength(0);
        const healthWhileStopped = await optional(runner, ["exec", name, "--", "node", "-e", HEALTH_SCRIPT], 15_000);
        evidence.healthWithoutInjection = healthWhileStopped.code === 0 ? firstLine(healthWhileStopped.stdout) : `exit ${healthWhileStopped.code}`;
        expect(healthWhileStopped.code).not.toBe(0);

        // Launching the entrypoint again without re-injection must fail closed, naming only the field.
        const missingRun = await optional(
          runner,
          ["exec", "-e", `OMB_GATEWAY_CONFIG_FILE=${GATEWAY_CONFIG_PATH}`, name, "--", "node", "/app/companion/src/gateway/main.ts"],
          30_000,
        );
        const missingText = `${missingRun.stdout}\n${missingRun.stderr}`;
        const missingLine = missingText.split(/\r?\n/).find((line) => line.startsWith('{"event":"config_invalid"')) ?? "";
        evidence.missingConfigRun = { code: missingRun.code, event: missingLine };
        expect(missingRun.code).toBe(2);
        expect(JSON.parse(missingLine)).toMatchObject({
          event: "config_invalid",
          code: "config_source",
          field: "OMB_GATEWAY_CONFIG_FILE",
        });
        expect(secretFree(missingText, bundle)).toBe(true);

        const reinjection = await injectEnrollmentBundle({ runner, sandboxName: name, bundle });
        const restarted = await startGatewayInSandbox({ runner, sandboxName: name });
        evidence.reinjectionCommands = reinjection.commands;
        evidence.restartJobId = restarted.jobId;
        expect(secretFree(JSON.stringify([reinjection.commands, restarted.commands]), bundle)).toBe(true);
        const healthzAgain = await pollHealth(runner, name);
        evidence.healthzAfterReinjection = healthzAgain;
        expect(healthzAgain).toBe('200 "ok"');
        expect((await optional(runner, ["exec", name, "--", "stat", "-c", "%a", GATEWAY_CONFIG_PATH], 30_000)).code).not.toBe(0);

        const finalLogs = (await must(runner, ["logs", name, "--tail", "500", "--no-color"], 30_000)).stdout;
        evidence.finalLogLeaks = forbidden.filter((form) => form.length > 0 && finalLogs.includes(form));
        expect(evidence.finalLogLeaks).toEqual([]);
        expect(secretFree(finalLogs, bundle)).toBe(true);

        console.log(`[gw402] evidence ${JSON.stringify(evidence)}`);
      } finally {
        await optional(runner, ["stop", name], 60_000);
        await optional(runner, ["remove", name], 60_000);
        const list = await optional(runner, ["list", "--format", "json"], 30_000);
        const items = list.code === 0 ? (JSON.parse(list.stdout) as Array<{ name?: string }>) : [];
        console.log(`[gw402] cleanup sandboxes=${JSON.stringify(items.map((item) => item.name ?? null))}`);
        expect(items.some((item) => item.name === name)).toBe(false);
      }
    },
    240_000,
  );
});