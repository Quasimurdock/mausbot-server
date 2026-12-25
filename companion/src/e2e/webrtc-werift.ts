// werift as the WebRTC implementation for the Node-hosted sidecar and the reference phone. werift is optional: the
// sidecar still runs alone without it. It is loaded on the first offer, never at start-up.
//
// Private network only: no STUN, no TURN, and every candidate that leaves this file has been reduced to a private
// host address (RFC 1918, Tailscale's 100.64/10 and fd7a:…, ULA, link-local, loopback). Public server-reflexive
// candidates are dropped even if the implementation gathered them anyway.
import { isIPv4, isIPv6 } from "node:net";

import type { CarrierChannel, CarrierPeer, CarrierProvider } from "./webrtc-carrier.ts";

/** Only private addresses, the same idea as openbot's isPrivateHostCandidate + privateNetworkSdp. */
export function isPrivateCarrierAddress(raw: string): boolean {
  let address = raw.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  if (address.startsWith("::ffff:")) address = address.slice(7);
  if (isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT; Tailscale assigns 100.64.0.0/10
      a === 127 ||
      (a === 169 && b === 254)
    );
  }
  if (isIPv6(address)) {
    if (address === "::1") return true;
    return /^f[cd][0-9a-f]{2}:/.test(address) || /^fe[89ab][0-9a-f]:/.test(address); // ULA fd7a:… included; link-local
  }
  return false;
}

/** null: not a candidate line. true/false: keep or drop. Only `typ host` on a private address is kept. */
export function isPrivateCandidateLine(line: string): boolean | null {
  if (!/^a=candidate:/i.test(line)) return null;
  const parts = line.slice(2).trim().split(/\s+/);
  if (parts.length < 8) return false;
  return parts[7] === "host" && isPrivateCarrierAddress(parts[4]);
}

/** The SDP without any candidate except private host ones. Used on what we send and on what we receive. */
export function privateNetworkSdp(sdp: string): string {
  const lines = sdp.split(/\r?\n/).filter((line) => {
    const keep = isPrivateCandidateLine(line);
    return keep === null || keep;
  });
  return `${lines.join("\r\n").replace(/\r\n$/, "")}\r\n`;
}

// A variable specifier keeps bundlers and type resolution out of it: werift is loaded only when an offer arrives.
const importDynamic = (specifier: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ specifier) as Promise<Record<string, unknown>>;

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof Uint8Array) return data; // Buffer too
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
};

const sdpText = (description: unknown): string => {
  if (typeof description === "string") return description;
  const sdp = (description as { sdp?: unknown } | null)?.sdp;
  return typeof sdp === "string" ? sdp : "";
};

interface WereiftChannel {
  label: string;
  readyState: string;
  bufferedAmount: number;
  send(data: Uint8Array): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
}

function wrapChannel(dc: WereiftChannel): CarrierChannel {
  const channel: CarrierChannel = {
    label: dc.label,
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send: (data) => dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength)),
    close: () => dc.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
  };
  dc.onopen = () => channel.onopen?.();
  dc.onmessage = (event) => {
    const bytes = toBytes(event.data);
    if (bytes) channel.onmessage?.(bytes);
  };
  dc.onclose = () => channel.onclose?.();
  return channel;
}

interface WeriftConnection {
  createDataChannel(label: string): WereiftChannel;
  createOffer(): Promise<unknown>;
  createAnswer(): Promise<unknown>;
  setLocalDescription(description: unknown): Promise<void>;
  setRemoteDescription(description: unknown): Promise<void>;
  close(): void;
  localDescription: unknown;
  iceGatheringState?: string;
  ondatachannel: ((event: { channel: WereiftChannel }) => void) | null;
  onicegatheringstatechange: (() => void) | null;
}

class WeriftPeer implements CarrierPeer {
  readonly #pc: WeriftConnection;
  readonly #gathered: Promise<void>;
  #markGathered: () => void = () => {};

  constructor(pc: WeriftConnection) {
    this.#pc = pc;
    this.#gathered = new Promise((resolve) => {
      this.#markGathered = resolve;
    });
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") this.#markGathered();
    };
  }

  createChannel(label: string): CarrierChannel {
    return wrapChannel(this.#pc.createDataChannel(label));
  }

  onChannel(handler: (channel: CarrierChannel) => void): void {
    this.#pc.ondatachannel = (event) => handler(wrapChannel(event.channel));
  }

  async #localSdp(): Promise<string> {
    // werift is configured to block until gathering completes; wait for it if that ever changes.
    if (!/^a=candidate:/m.test(sdpText(this.#pc.localDescription))) {
      await Promise.race([this.#gathered, new Promise<void>((resolve) => setTimeout(resolve, 2_500).unref?.())]);
    }
    return privateNetworkSdp(sdpText(this.#pc.localDescription));
  }

  async offer(): Promise<string> {
    const offer = await this.#pc.createOffer();
    await this.#pc.setLocalDescription(offer);
    return this.#localSdp();
  }

  async answer(offerSdp: string): Promise<string> {
    await this.#pc.setRemoteDescription({ type: "offer", sdp: privateNetworkSdp(offerSdp) });
    const answer = await this.#pc.createAnswer();
    await this.#pc.setLocalDescription(answer);
    return this.#localSdp();
  }

  async acceptAnswer(answerSdp: string): Promise<void> {
    await this.#pc.setRemoteDescription({ type: "answer", sdp: privateNetworkSdp(answerSdp) });
  }

  close(): void {
    this.#markGathered();
    this.#pc.close();
  }
}

export const loadWerift: () => Promise<CarrierProvider> = async () => {
  const module = await importDynamic("werift");
  const PeerConnection = module.RTCPeerConnection as new (config: Record<string, unknown>) => WeriftConnection;
  if (typeof PeerConnection !== "function") throw new Error("werift has no RTCPeerConnection");
  return {
    createPeer: async () => {
      // No STUN, no TURN, no mDNS: the only candidates are host addresses on this machine's interfaces.
      const pc = new PeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
      return new WeriftPeer(pc);
    },
  };
};
