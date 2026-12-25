import { spawn } from "node:child_process";

/** One `msb` invocation. Injected so tests assert on argv instead of starting VMs. */
export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the process could not be started at all (no `msb` on PATH, EACCES). */
  readonly spawnError?: string;
}

export interface CommandRunner {
  run(argv: readonly string[], timeoutMs: number): Promise<CommandResult>;
}

/** The default runner: `msb` from PATH, no shell, stdout/stderr captured, killed on timeout. */
export function msbRunner(msbPath = "msb"): CommandRunner {
  return {
    run: (argv, timeoutMs) =>
      new Promise<CommandResult>((resolve) => {
        let settled = false;
        const done = (result: CommandResult) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        const child = spawn(msbPath, [...argv], { windowsHide: true });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill();
          done({ code: 124, stdout, stderr: `${stderr}\nmsb: timed out after ${timeoutMs}ms` });
        }, timeoutMs);
        child.on("error", (error: Error) => {
          clearTimeout(timer);
          done({ code: 127, stdout, stderr, spawnError: error.message });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          done({ code: code ?? 0, stdout, stderr });
        });
      }),
  };
}