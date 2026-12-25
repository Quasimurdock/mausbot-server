import { spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { credentialHash, fromB64u, keyId, psk } from "../../src/e2e/credentials.ts";
import { TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { dial } from "../../src/e2e/phone.ts";
import type { E2ESession } from "../../src/e2e/session.ts";
import { decodeSignal, encodeSignal, SIGNAL_VERSION } from "../../src/e2e/signal.ts";
import { upgradePhoneToWebRtc, type CarrierPhase } from "../../src/e2e/webrtc-carrier.ts";
import { isPrivateCarrierAddress, isPrivateCandidateLine, privateNetworkSdp } from "../../src/e2e/webrtc-werift.ts";
import { waitFor } from "./wait.ts";

const SERVER = fileURLToPath(new URL("../../src/e2e/interop-server.ts", import.meta.url));

interface Ready {
  direct: string;
  k: string;
  deviceToken: string;
}

let child: ChildProcess;
let ready: Ready;
let serverLog = "";

beforeAll(async () => {
  child = spawn(process.execPath, [SERVER, "--port", "0", "--ping-interval-ms", "200"], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr!.on("data", (chunk: Buffer) => (serverLog += chunk.toString()));
  ready = await new Promise<Ready>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n").find((candidate) => candidate.startsWith("{"));
      if (line && out.includes("\n")) resolve(JSON.parse(line) as Ready);
    });
    child.once("exit", (code) => reject(new Error(`interop server exited ${code}`)));
  });
}, 20_000);

afterAll(() => {
  child?.kill("SIGTERM");
});

const pskFor = (token: string) => psk(credentialHash(token), keyId(fromB64u(ready.k)!));

function connect(): Promise<E2ESession<never>> {
  return dial({
    url: ready.direct,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic: fromB64u(ready.k)!,
    psk: pskFor(ready.deviceToken),
    app: "test/1",
    pingIntervalMs: 200,
    pingTimeoutMs: 1_000,
  });
}

function http(session: E2ESession<never>, method: string, path: string, body?: Buffer): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { method, path, host: "companion", headers: body ? { "Content-Length": String(body.length) } : {}, createConnection: () => session.openStream() },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const pattern = (start: number, length: number) => Buffer.from(Array.from({ length }, (_, index) => (start + index) % 251));

describe("carrier signalling records", () => {
  it("round-trip inside the session and refuse anything malformed", () => {
    const offer = { t: "webrtc.offer", sdp: "v=0\r\na=candidate:1 1 udp 1 100.64.1.2 1234 typ host" } as const;
    const wire = encodeSignal(offer);
    expect(wire[0]).toBe(SIGNAL_VERSION);
    expect(decodeSignal(wire)).toEqual(offer);
    expect(decodeSignal(encodeSignal({ t: "webrtc.switch" }))).toEqual({ t: "webrtc.switch" });
    expect(decodeSignal(encodeSignal({ t: "webrtc.reject", reason: "unavailable" }))).toEqual({ t: "webrtc.reject", reason: "unavailable" });
    const candidate = { t: "webrtc.candidate", candidate: "a=candidate:1 1 UDP 2114977791 100.64.1.2 52778 typ host", mid: "0" } as const;
    expect(decodeSignal(encodeSignal(candidate))).toEqual(candidate);

    expect(decodeSignal(Buffer.alloc(0))).toBeNull();
    expect(decodeSignal(Buffer.from([SIGNAL_VERSION, ...Buffer.from("not json")]))).toBeNull();
    expect(decodeSignal(encodeSignal({ t: "webrtc.answer", sdp: "" }))).toBeNull();
    expect(decodeSignal(Buffer.concat([Buffer.from([SIGNAL_VERSION]), Buffer.from(JSON.stringify({ t: "eval" }))]))).toBeNull();
    expect(decodeSignal(Buffer.concat([Buffer.from([SIGNAL_VERSION]), Buffer.alloc(20 * 1024, 0x20)]))).toBeNull();
    expect(decodeSignal(Buffer.concat([Buffer.from([SIGNAL_VERSION]), Buffer.from(JSON.stringify({ t: "webrtc.candidate", candidate: "a=candidate:1 1 UDP 1 8.8.8.8 1 typ host", mid: "0" }))]))).not.toBeNull(); // address policy is applied by the carrier, not the codec
    expect(decodeSignal(Buffer.concat([Buffer.from([SIGNAL_VERSION]), Buffer.from("{\"t\":\"webrtc.candidate\",\"candidate\":\"candidate:1 1 UDP 1 1 typ host\",\"mid\":\"0\"}")]))).toBeNull();
  });
});

describe("private-network-only candidates", () => {
  it("keeps LAN, Tailscale, loopback and ULA, and drops everything public", () => {
    for (const address of ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.20", "100.64.0.1", "100.127.1.1", "127.0.0.1", "169.254.9.9", "fd7a:115c:a1e0::1234", "fd12::1", "fe80::1", "::1", "::ffff:100.100.1.2"]) {
      expect(isPrivateCarrierAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "117.185.46.173", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "2001:4860:4860::8888", "not-an-address"]) {
      expect(isPrivateCarrierAddress(address), address).toBe(false);
    }
  });

  it("reduces an SDP to private host candidates only", () => {
    const sdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 10.1.53.108 51621 typ host generation 0",
      "a=candidate:2 1 udp 1677729535 117.185.46.173 51621 typ srflx raddr 10.1.53.108 rport 51621",
      "a=candidate:3 1 udp 1677729535 100.100.2.3 41000 typ srflx raddr 100.100.2.3 rport 41000",
      "a=candidate:4 1 udp 2122260223 fd7a:115c:a1e0::1234 41001 typ host generation 0",
      "a=candidate:5 1 udp 2122260223 203.0.113.9 41002 typ host generation 0",
      "a=end-of-candidates",
    ].join("\r\n");
    const reduced = privateNetworkSdp(sdp);
    expect(reduced).toContain("10.1.53.108");
    expect(reduced).toContain("fd7a:115c:a1e0::1234");
    expect(reduced).not.toContain("117.185.46.173");
    expect(reduced).not.toContain("203.0.113.9");
    expect(isPrivateCandidateLine("a=candidate:3 1 udp 1 100.100.2.3 41000 typ srflx raddr 100.100.2.3 rport 41000")).toBe(false);
    expect(isPrivateCandidateLine("v=0")).toBeNull();
  });
});

describe("a live session on a WebRTC DataChannel", () => {
  it("negotiates over the encrypted WebSocket, switches once, and keeps carrying requests and bytes", async () => {
    const session = await connect();
    // Before: plain WebSocket carrier.
    expect((await http(session, "GET", "/api/health")).body.toString()).toEqual('{"ok":true}');

    const phases: CarrierPhase[] = [];
    const reached = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`carrier stuck in ${phases.join(" → ")}; server: ${serverLog}`)), 15_000);
      upgradePhoneToWebRtc(session, {
        onPhase: (phase) => {
          phases.push(phase);
          if (phase === "dc") {
            clearTimeout(timer);
            resolve();
          }
        },
      });
    });
    await reached;
    expect(phases).toEqual(["negotiating", "switching", "dc"]);
    // The computer reports the switch from its own side; the server process is the proof it moved off the WebSocket.
    await waitFor(() => serverLog.includes("carrier dc"));
    expect(serverLog).toContain("carrier dc");

    // After: the same session, same Noise keys, same yamux streams — now carried by SCTP over DTLS over UDP.
    const health = await http(session, "GET", "/api/health");
    expect(health.status).toBe(200);
    expect(health.body.toString()).toEqual('{"ok":true}');

    const big = await http(session, "GET", "/bytes?n=1048576");
    expect(big.status).toBe(200);
    expect(big.body.length).toBe(1_048_576);
    expect(big.body.subarray(0, 8).equals(pattern(0, 8))).toBe(true);
    expect(big.body.subarray(700_000, 700_008).equals(pattern(700_000, 8))).toBe(true);

    const sent = pattern(17, 300_000);
    const echoed = await http(session, "POST", "/echo", sent);
    expect(echoed.status).toBe(200);
    expect(echoed.body.length).toBe(sent.length);
    expect(echoed.body.equals(sent)).toBe(true);

    const parallel = await Promise.all([1, 2, 3, 4].map((n) => http(session, "GET", `/bytes?n=${120_000 + n}`)));
    for (const [index, reply] of parallel.entries()) expect(reply.body.length).toBe(120_000 + index + 1);

    // Several sequential round trips: records keep their nonce order across the switch.
    for (let i = 0; i < 12; i += 1) expect((await http(session, "GET", "/api/health")).status).toBe(200);
    session.close(1000);
  }, 40_000);

  it("stays on the WebSocket when no WebRTC implementation is available", async () => {
    serverLog = "";
    const session = await connect();
    const phases: CarrierPhase[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no failure reported")), 5_000);
      upgradePhoneToWebRtc(session, {
        load: async () => {
          throw new Error("no WebRTC here");
        },
        onPhase: (phase) => {
          phases.push(phase);
          if (phase === "failed") {
            clearTimeout(timer);
            resolve();
          }
        },
      });
    });
    expect(phases).toEqual(["negotiating", "failed"]);
    expect((await http(session, "GET", "/api/health")).status).toBe(200);
    expect(serverLog).not.toContain("carrier dc");
    session.close(1000);
  }, 20_000);
});
