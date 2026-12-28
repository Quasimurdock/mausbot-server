// GW-702: a size-capped rotating writer so one noisy identity cannot fill the host disk through operator logs.
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import { DEFAULT_LOG_ROTATION } from "./limits.ts";

export interface RotatingLogOptions {
  readonly file: string;
  readonly maxBytes?: number;
  /** Total files kept, the live one included: `file`, `file.1` .. `file.(keep-1)`. */
  readonly keep?: number;
}

/**
 * Append-only writer that rotates before a write would push the live file over `maxBytes`. A record is written whole
 * even when it is larger than the cap; the next write rotates, so a log line is never split.
 */
export class RotatingLog {
  readonly file: string;
  readonly maxBytes: number;
  readonly keep: number;
  private fd: number | null = null;
  private written = 0;
  private closed = false;

  constructor(options: RotatingLogOptions) {
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_ROTATION.maxBytes;
    const keep = options.keep ?? DEFAULT_LOG_ROTATION.keep;
    if (options.file.length === 0) throw new Error("rotating log needs a file path");
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error("rotating log maxBytes must be a positive integer");
    }
    if (!Number.isInteger(keep) || keep < 1) throw new Error("rotating log keep must be a positive integer");
    this.file = options.file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    mkdirSync(dirname(this.file), { recursive: true });
    this.open();
  }

  get size(): number {
    return this.written;
  }

  /** Existing files, live first then backups, including only those that exist right now. */
  files(): string[] {
    const paths = [this.file];
    for (let index = 1; index < this.keep; index += 1) paths.push(`${this.file}.${index}`);
    return paths.filter((path) => existsSync(path));
  }

  write(chunk: string | Uint8Array): void {
    if (this.closed) throw new Error("rotating log is closed");
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    if (bytes.length === 0) return;
    if (this.written > 0 && this.written + bytes.length > this.maxBytes) this.rotate();
    if (this.fd === null) this.open();
    const fd = this.fd;
    if (fd === null) throw new Error("rotating log is closed");
    writeSync(fd, bytes);
    this.written += bytes.length;
  }

  rotate(): void {
    if (this.closed) throw new Error("rotating log is closed");
    this.closeFd();
    if (this.keep === 1) {
      rmSync(this.file, { force: true });
    } else {
      rmSync(`${this.file}.${this.keep - 1}`, { force: true });
      for (let index = this.keep - 2; index >= 1; index -= 1) {
        const from = `${this.file}.${index}`;
        if (existsSync(from)) renameSync(from, `${this.file}.${index + 1}`);
      }
      if (existsSync(this.file)) renameSync(this.file, `${this.file}.1`);
    }
    this.open();
  }

  close(): void {
    this.closed = true;
    this.closeFd();
  }

  private open(): void {
    try {
      this.written = statSync(this.file).size;
    } catch {
      this.written = 0;
    }
    this.fd = openSync(this.file, "a");
  }

  private closeFd(): void {
    if (this.fd === null) return;
    closeSync(this.fd);
    this.fd = null;
  }
}