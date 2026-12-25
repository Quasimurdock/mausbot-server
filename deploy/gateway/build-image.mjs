#!/usr/bin/env node
// Builds the web-gateway OCI image without a Docker engine: saves the pinned
// node:24-alpine base archive with msb, appends one gateway layer and the image
// metadata to the docker-archive, then loads it back with msb. Node 24 built-ins only.
//
//   node deploy/gateway/build-image.mjs
//   node deploy/gateway/build-image.mjs --tag omb-gateway:0.1.0 --out build/omb-gateway.tar
//
// deploy/gateway/Dockerfile carries the same metadata for Docker builders.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..");

const DEFAULT_BASE = "docker.m.daocloud.io/library/node:24-alpine";
const BASE_DIGEST = "sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70";
const DEFAULT_TAG = "omb-gateway:0.1.0";
const JOSE_VERSION = "6.2.10";
const ENTRY_FILE = "companion/src/gateway/main.ts";
const ENTRYPOINT = ["node", "/app/companion/src/gateway/main.ts"];
const IMAGE_USER = "1000:1000";
const NODE_OPTIONS = "--max-old-space-size=256";
const HEALTHCHECK_CMD = [
  "node",
  "-e",
  "fetch('http://127.0.0.1:8090/healthz',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))",
];
const ALLOWED_PACKAGES = new Set(["jose"]);
// The controller injects the enrollment bundle here (mode 0600), as in the Dockerfile.
const RUNTIME_DIRS = [{ path: "run/omb-gateway/", mode: 0o700, uid: 1000, gid: 1000, uname: "node", gname: "node" }];
const BLOCK = 512;
const TAR_MTIME = sourceDateEpoch();

function sourceDateEpoch() {
  const parsed = Number(process.env.SOURCE_DATE_EPOCH);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 1767225600;
}

function parseArgs(argv) {
  const options = { tag: DEFAULT_TAG, base: DEFAULT_BASE, baseArchive: null, out: null, load: true, msb: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[index];
    };
    if (arg === "--tag") options.tag = value();
    else if (arg === "--base") options.base = value();
    else if (arg === "--base-archive") options.baseArchive = value();
    else if (arg === "--out") options.out = value();
    else if (arg === "--msb") options.msb = value();
    else if (arg === "--no-load") options.load = false;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node deploy/gateway/build-image.mjs [--tag <ref>] [--base <ref>] [--base-archive <tar>]\n" +
          "                                          [--out <tar>] [--msb <path>] [--no-load]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function slug(text) {
  return text.replaceAll(/[^A-Za-z0-9._-]/g, "_");
}

function findMsb(explicit) {
  if (explicit) return explicit;
  if (process.env.OMB_MSB_PATH) return process.env.OMB_MSB_PATH;
  const binary = process.platform === "win32" ? "msb.exe" : "msb";
  const cached = join(homedir(), ".msb", "bin", binary);
  if (existsSync(cached)) return cached;
  return "msb";
}

function runMsb(msbPath, args, timeout = 600_000) {
  const result = spawnSync(msbPath, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`cannot run ${msbPath} ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`msb ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout;
}

function firstMatch(text, pattern) {
  const match = pattern.exec(text);
  return match ? match[1].trim() : null;
}

function imageDigest(msbPath, ref) {
  const digest = firstMatch(runMsb(msbPath, ["image", "inspect", ref]), /^Digest:\s+(\S+)/m);
  if (!digest) throw new Error(`msb image inspect ${ref} printed no digest`);
  return digest;
}

function cString(buffer, offset, length) {
  let end = offset;
  const limit = Math.min(offset + length, buffer.length);
  while (end < limit && buffer[end] !== 0) end += 1;
  return buffer.toString("utf8", offset, end);
}

function octal(buffer, offset, length) {
  const text = buffer
    .toString("ascii", offset, offset + length)
    .split("\0")[0]
    .trim();
  return text.length === 0 ? 0 : Number.parseInt(text, 8);
}

function readFully(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, position + read);
    if (count <= 0) throw new Error("unexpected end of archive");
    read += count;
  }
  return buffer;
}

function listTar(fd) {
  const total = fstatSync(fd).size;
  const entries = [];
  let offset = 0;
  let pendingName = null;
  while (offset + BLOCK <= total) {
    const header = readFully(fd, BLOCK, offset);
    if (header.every((byte) => byte === 0)) break;
    let name = cString(header, 0, 100);
    const prefix = cString(header, 345, 155);
    if (prefix.length > 0) name = `${prefix}/${name}`;
    const size = octal(header, 124, 12);
    const mode = octal(header, 100, 8);
    const typeflag = String.fromCharCode(header[156] === 0 ? 0x30 : header[156]);
    const dataOffset = offset + BLOCK;
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (typeflag === "L") {
      pendingName = cString(readFully(fd, size, dataOffset), 0, size);
      offset = dataOffset + padded;
      continue;
    }
    if (typeflag === "x") {
      const pax = readFully(fd, size, dataOffset).toString("utf8");
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(pax);
      if (match) pendingName = match[1];
      offset = dataOffset + padded;
      continue;
    }
    if (pendingName !== null) {
      name = pendingName;
      pendingName = null;
    }
    entries.push({ name, size, mode, typeflag, header, dataOffset, padded });
    offset = dataOffset + padded;
  }
  return entries;
}

function writeOctal(header, offset, length, value) {
  header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
}

function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return { prefix: "", base: name };
  for (let index = name.length - 1; index > 0; index -= 1) {
    if (name[index] !== "/") continue;
    const prefix = name.slice(0, index);
    const base = name.slice(index + 1);
    if (Buffer.byteLength(base) <= 100 && Buffer.byteLength(prefix) <= 155) return { prefix, base };
  }
  throw new Error(`tar path is too long: ${name}`);
}

function tarHeader({ name, size = 0, mode = 0o644, typeflag = "0", mtime = TAR_MTIME, uid = 0, gid = 0, uname = "root", gname = "root" }) {
  const header = Buffer.alloc(BLOCK);
  const { prefix, base } = splitName(name);
  header.write(base, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, uid);
  writeOctal(header, 116, 8, gid);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(uname, 265, 32, "utf8");
  header.write(gname, 297, 32, "utf8");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  if (prefix.length > 0) header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function buildLayerTar(files, dirs) {
  const entries = new Map();
  const ensureDir = (path) => {
    if (!entries.has(path)) {
      entries.set(path, { data: null, mode: 0o755, typeflag: "5", uid: 0, gid: 0, uname: "root", gname: "root" });
    }
  };
  for (const dir of dirs) {
    const parts = dir.path.split("/");
    for (let index = 1; index < parts.length; index += 1) ensureDir(`${parts.slice(0, index).join("/")}/`);
    entries.set(dir.path, {
      data: null,
      mode: dir.mode,
      typeflag: "5",
      uid: dir.uid,
      gid: dir.gid,
      uname: dir.uname,
      gname: dir.gname,
    });
  }
  for (const file of files) {
    const parts = file.path.split("/");
    for (let index = 1; index < parts.length; index += 1) ensureDir(`${parts.slice(0, index).join("/")}/`);
    entries.set(file.path, { data: file.data, mode: 0o644, typeflag: "0", uid: 0, gid: 0, uname: "root", gname: "root" });
  }
  const chunks = [];
  for (const name of [...entries.keys()].sort()) {
    const entry = entries.get(name);
    const size = entry.data === null ? 0 : entry.data.length;
    chunks.push(tarHeader({ name, ...entry, size }));
    if (entry.data !== null) {
      chunks.push(entry.data);
      const pad = (BLOCK - (size % BLOCK)) % BLOCK;
      if (pad > 0) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

function stripComments(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const current = source[index];
    const following = source[index + 1];
    if (current === "/" && following === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (current === "/" && following === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }
    if (current === '"' || current === "'" || current === "`") {
      out += current;
      index += 1;
      while (index < source.length) {
        const char = source[index];
        out += char;
        index += 1;
        if (char === "\\") {
          out += source[index] ?? "";
          index += 1;
          continue;
        }
        if (char === current) break;
      }
      continue;
    }
    out += current;
    index += 1;
  }
  return out;
}

function importSpecifiers(source) {
  const code = stripComments(source);
  const found = [];
  const patterns = [
    /(?:^|\n)[ \t]*(?:import|export)\b[\s\S]*?\bfrom\s*["']([^"']+)["']/g,
    /(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

function runtimeClosure(entry) {
  const seen = new Set();
  const packages = new Set();
  const queue = [resolve(REPO_ROOT, entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        if (!existsSync(target)) throw new Error(`${relative(REPO_ROOT, file)} imports missing ${specifier}`);
        queue.push(target);
        continue;
      }
      packages.add(specifier);
    }
  }
  return { files: [...seen].sort(), packages: [...packages].sort() };
}

function joseFiles() {
  const packageDir = realpathSync(join(REPO_ROOT, "node_modules", "jose"));
  const version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  if (version !== JOSE_VERSION) {
    throw new Error(`node_modules/jose is ${version}, expected ${JOSE_VERSION}; run pnpm install --frozen-lockfile`);
  }
  const files = [];
  const add = (relativePath) => {
    files.push({
      path: `app/node_modules/jose/${relativePath.replaceAll(sep, "/")}`,
      data: readFileSync(join(packageDir, relativePath)),
    });
  };
  add("package.json");
  if (existsSync(join(packageDir, "LICENSE.md"))) add("LICENSE.md");
  const walk = (relativeDir) => {
    for (const entry of readdirSync(join(packageDir, relativeDir), { withFileTypes: true })) {
      const next = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) add(next);
    }
  };
  walk("dist/webapi");
  return files;
}

function mergeEnv(base, overrides) {
  const pending = new Map(Object.entries(overrides));
  const result = [];
  for (const entry of base) {
    const key = entry.slice(0, entry.indexOf("="));
    if (pending.has(key)) {
      result.push(`${key}=${pending.get(key)}`);
      pending.delete(key);
    } else {
      result.push(entry);
    }
  }
  for (const [key, value] of pending) result.push(`${key}=${value}`);
  return result;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const msbPath = findMsb(options.msb);
  const stageDir = join(tmpdir(), "omb-gateway-image");
  mkdirSync(stageDir, { recursive: true });

  const baseArchive = options.baseArchive ? resolve(options.baseArchive) : join(stageDir, `base-${slug(options.base)}.tar`);
  if (!options.baseArchive) {
    if (msbPath && options.base === DEFAULT_BASE) {
      const digest = imageDigest(msbPath, options.base);
      if (digest !== BASE_DIGEST) {
        throw new Error(`base ${options.base} is ${digest}; update BASE_DIGEST and deploy/gateway/Dockerfile or pass --base-archive`);
      }
    }
    runMsb(msbPath, ["image", "save", options.base, "-o", baseArchive]);
  }

  const baseFd = openSync(baseArchive, "r");
  let archiveSha256;
  let outPath;
  let layerDigest;
  let configSha;
  let files;
  try {
    const entries = listTar(baseFd);
    const readEntry = (name) => {
      const entry = entries.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(`${baseArchive} has no ${name}`);
      return readFully(baseFd, entry.size, entry.dataOffset);
    };
    const manifest = JSON.parse(readEntry("manifest.json").toString("utf8"));
    if (!Array.isArray(manifest) || manifest.length !== 1) throw new Error(`${baseArchive} is not a single-image docker archive`);
    const oldConfigName = manifest[0].Config;
    const baseLayers = manifest[0].Layers;
    for (const layerName of baseLayers) {
      if (!entries.some((entry) => entry.name === layerName)) throw new Error(`${baseArchive} is missing layer ${layerName}`);
    }
    const baseConfig = JSON.parse(readEntry(oldConfigName).toString("utf8"));

    const closure = runtimeClosure(ENTRY_FILE);
    for (const name of closure.packages) {
      if (!ALLOWED_PACKAGES.has(name)) throw new Error(`runtime imports "${name}", which the image does not carry`);
    }
    for (const file of closure.files) {
      const path = relative(REPO_ROOT, file).replaceAll(sep, "/");
      if (!path.startsWith("companion/src/")) throw new Error(`runtime closure leaves companion/src: ${path}`);
    }
    files = [
      { path: "app/companion/package.json", data: readFileSync(join(REPO_ROOT, "companion", "package.json")) },
      ...closure.files.map((file) => ({
        path: `app/${relative(REPO_ROOT, file).replaceAll(sep, "/")}`,
        data: readFileSync(file),
      })),
      ...joseFiles(),
    ].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

    const layer = buildLayerTar(files, RUNTIME_DIRS);
    layerDigest = createHash("sha256").update(layer).digest("hex");
    const created = new Date(TAR_MTIME * 1000).toISOString();
    const imageConfig = {
      architecture: baseConfig.architecture,
      config: {
        ...baseConfig.config,
        User: IMAGE_USER,
        WorkingDir: "/app",
        Entrypoint: ENTRYPOINT,
        Cmd: [],
        Env: mergeEnv(baseConfig.config?.Env ?? [], {
          NODE_ENV: "production",
          NODE_OPTIONS,
          HOME: "/home/node",
        }),
        ExposedPorts: { "8080/tcp": {}, "8090/tcp": {} },
        Healthcheck: {
          Test: ["CMD", ...HEALTHCHECK_CMD],
          Interval: 30_000_000_000,
          Timeout: 5_000_000_000,
          StartPeriod: 10_000_000_000,
          Retries: 3,
        },
      },
      created,
      history: [
        ...(baseConfig.history ?? []),
        {
          created,
          created_by: "COPY deploy/gateway gateway runtime closure /app",
          comment: `omb-gateway runtime: ${closure.files.length} companion files, companion/package.json, jose ${JOSE_VERSION}`,
          empty_layer: false,
        },
      ],
      os: baseConfig.os,
      rootfs: {
        type: baseConfig.rootfs?.type ?? "layers",
        diff_ids: [...(baseConfig.rootfs?.diff_ids ?? []), `sha256:${layerDigest}`],
      },
    };
    const configBytes = Buffer.from(JSON.stringify(imageConfig), "utf8");
    configSha = createHash("sha256").update(configBytes).digest("hex");
    const configName = `${configSha}.json`;
    const layerName = `${layerDigest}/layer.tar`;
    const newManifest = [{ Config: configName, RepoTags: [options.tag], Layers: [...baseLayers, layerName] }];
    const manifestBytes = Buffer.from(`${JSON.stringify(newManifest, null, 2)}\n`, "utf8");

    outPath = options.out ? resolve(options.out) : join(stageDir, `${slug(options.tag)}.tar`);
    mkdirSync(dirname(outPath), { recursive: true });
    if (existsSync(outPath)) unlinkSync(outPath);

    const outFd = openSync(outPath, "w");
    const hash = createHash("sha256");
    const writeBuffer = (buffer) => {
      let written = 0;
      while (written < buffer.length) written += writeSync(outFd, buffer, written, buffer.length - written);
      hash.update(buffer);
    };
    const writeFileEntry = (name, data) => {
      writeBuffer(tarHeader({ name, size: data.length }));
      writeBuffer(data);
      const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
      if (pad > 0) writeBuffer(Buffer.alloc(pad));
    };
    try {
      writeFileEntry("manifest.json", manifestBytes);
      writeFileEntry(configName, configBytes);
      for (const entry of entries) {
        if (entry.name === "manifest.json" || entry.name === oldConfigName) continue;
        if (entry.typeflag !== "0" && entry.typeflag !== "5") {
          throw new Error(`unsupported entry in base archive: ${entry.name} (type ${entry.typeflag})`);
        }
        writeBuffer(entry.header);
        if (entry.typeflag === "0") {
          const chunk = Buffer.allocUnsafe(Math.min(4 * 1024 * 1024, Math.max(entry.padded, 1)));
          let remaining = entry.padded;
          let position = entry.dataOffset;
          while (remaining > 0) {
            const length = Math.min(chunk.length, remaining);
            const count = readSync(baseFd, chunk, 0, length, position);
            if (count <= 0) throw new Error(`unexpected end of ${baseArchive}`);
            writeBuffer(chunk.subarray(0, count));
            position += count;
            remaining -= count;
          }
        }
      }
      writeFileEntry(`${layerDigest}/VERSION`, Buffer.from("1.0\n"));
      writeFileEntry(`${layerDigest}/json`, Buffer.from("{}"));
      writeBuffer(tarHeader({ name: layerName, size: layer.length }));
      writeBuffer(layer);
      const pad = (BLOCK - (layer.length % BLOCK)) % BLOCK;
      if (pad > 0) writeBuffer(Buffer.alloc(pad));
      writeBuffer(Buffer.alloc(BLOCK * 2));
    } finally {
      closeSync(outFd);
    }
    archiveSha256 = hash.digest("hex");
  } finally {
    closeSync(baseFd);
  }

  const summary = {
    image: options.tag,
    base: options.base,
    baseDigest: BASE_DIGEST,
    layerDiffId: `sha256:${layerDigest}`,
    configDigest: `sha256:${configSha}`,
    archive: outPath,
    archiveSha256,
    archiveBytes: statSync(outPath).size,
    files: files.map((file) => file.path),
  };
  if (options.load) {
    runMsb(msbPath, ["image", "load", "-i", outPath]);
    const inspect = runMsb(msbPath, ["image", "inspect", options.tag]);
    summary.imageDigest = firstMatch(inspect, /^Digest:\s+(\S+)/m);
    summary.imageSize = firstMatch(inspect, /^Size:\s+(.+)$/m);
    if (!summary.imageDigest) throw new Error(`msb image inspect ${options.tag} printed no digest`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main();