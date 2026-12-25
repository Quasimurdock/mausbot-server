// node-datachannel (libdatachannel) as the preferred WebRTC implementation for the Node-hosted sidecar and the
// reference phone. It is optional and loaded on the first offer, never at start-up. werift remains a pure-JavaScript
// fallback (webrtc-werift.ts).
//
// libdatachannel negotiates automatically: creating a channel on one side produces the offer, setting a remote
// description on the other produces the answer, and candidates are trickled one by one. Only private host candidates
// ever leave this file; no STUN or TURN is configured.
import type { CarrierChannel, CarrierPeer, CarrierProvider } from "./webrtc-carrier.ts";
import { isPrivateCandidateLine, privateNetworkSdp } from "./webrtc-werift.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type NdcChannelRaw = any;
type NdcPeerRaw = any;

const importDynamic = (specifier: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ specifier) as Promise<Record<string, unknown>>;

class NdcChannel implements CarrierChannel {
  readonly #dc: NdcChannelRaw;
  #closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((data: Uint8Array) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(dc: NdcChannelRaw) {
    this.#dc = dc;
    dc.onMessage((message: string | Buffer) => {
      const bytes = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.isBuffer(message) ? message : Buffer.from(message as ArrayBuffer);
      this.onmessage?.(bytes);
    });
    dc.onOpen(() => this.onopen?.());
    dc.onClosed(() => {
      if (this.#closed) return;
      this.#closed = true;
      this.onclose?.();
    });
  }

  get label(): string {
    return String(this.#dc.getLabel());
  }

  get readyState(): string {
    if (this.#closed) return "closed";
    return this.#dc.isOpen() ? "open" : "connecting";
  }

  get bufferedAmount(): number {
    return Number(this.#dc.bufferedAmount());
  }

  send(data: Uint8Array): void {
    // A reference to the same bytes, not a copy: the record was just sealed and is not reused.
    const ok = this.#dc.sendMessageBinary(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    if (ok === false) throw new Error("datachannel refused the message");
  }

  close(): void {
    try {
      this.#dc.close();
    } catch {
      /* already closed */
    }
  }
}

class NdcPeer implements CarrierPeer {
  readonly #pc: NdcPeerRaw;
  #channelHandler: ((channel: CarrierChannel) => void) | null = null;
  readonly #candidateHandlers: Array<(candidate: string, mid: string) => void> = [];
  readonly #descriptions: Array<{ type: string; sdp: string }> = [];
  readonly #descriptionWaiters: Array<{ type: string; resolve: (sdp: string) => void }> = [];
  readonly #pendingRemote: Array<{ candidate: string; mid: string }> = [];
  #remoteSet = false;

  constructor(pc: NdcPeerRaw) {
    this.#pc = pc;
    pc.onDataChannel((dc: NdcChannelRaw) => this.#channelHandler?.(new NdcChannel(dc)));
    pc.onLocalDescription((sdp: string, type: string) => {
      const kind = String(type).toLowerCase();
      const waiter = this.#descriptionWaiters.find((entry) => entry.type === kind);
      if (waiter) {
        this.#descriptionWaiters.splice(this.#descriptionWaiters.indexOf(waiter), 1);
        waiter.resolve(sdp);
      } else this.#descriptions.push({ type: kind, sdp });
    });
    pc.onLocalCandidate((candidate: string, mid: string) => {
      // Policy at the source: anything that is not a private host candidate is never handed out.
      if (isPrivateCandidateLine(candidate) !== true) return;
      for (const handler of this.#candidateHandlers) handler(candidate, mid);
    });
  }

  createChannel(label: string): CarrierChannel {
    return new NdcChannel(this.#pc.createDataChannel(label));
  }

  onChannel(handler: (channel: CarrierChannel) => void): void {
    this.#channelHandler = handler;
  }

  onLocalCandidate(handler: (candidate: string, mid: string) => void): void {
    this.#candidateHandlers.push(handler);
  }

  addRemoteCandidate(candidate: string, mid: string): void {
    // Defence on the receiving side too: a peer may only make us probe private addresses.
    if (isPrivateCandidateLine(candidate) !== true) return;
    if (!this.#remoteSet) {
      this.#pendingRemote.push({ candidate, mid });
      return;
    }
    this.#pc.addRemoteCandidate(candidate, mid);
  }

  #description(type: "offer" | "answer"): Promise<string> {
    const index = this.#descriptions.findIndex((entry) => entry.type === type);
    if (index >= 0) return Promise.resolve(this.#descriptions.splice(index, 1)[0].sdp);
    return new Promise((resolve) => this.#descriptionWaiters.push({ type, resolve }));
  }

  async offer(): Promise<string> {
    return privateNetworkSdp(await this.#description("offer"));
  }

  async answer(offerSdp: string): Promise<string> {
    this.#pc.setRemoteDescription(privateNetworkSdp(offerSdp), "offer");
    this.#flushRemote();
    return privateNetworkSdp(await this.#description("answer"));
  }

  async acceptAnswer(answerSdp: string): Promise<void> {
    this.#pc.setRemoteDescription(privateNetworkSdp(answerSdp), "answer");
    this.#flushRemote();
  }

  #flushRemote(): void {
    this.#remoteSet = true;
    for (const { candidate, mid } of this.#pendingRemote.splice(0)) this.#pc.addRemoteCandidate(candidate, mid);
  }

  close(): void {
    try {
      this.#pc.close();
    } catch {
      /* already closed */
    }
  }
}

export const loadNodeDataChannel: () => Promise<CarrierProvider> = async () => {
  const loaded = await importDynamic("node-datachannel");
  const module = (loaded.default ?? loaded) as Record<string, unknown>;
  const PeerConnection = (module.PeerConnection ?? (loaded.default as Record<string, unknown> | undefined)?.PeerConnection) as
    | (new (name: string, config: Record<string, unknown>) => NdcPeerRaw)
    | undefined;
  if (typeof PeerConnection !== "function") throw new Error("node-datachannel has no PeerConnection");
  let counter = 0;
  return {
    createPeer: async () => new NdcPeer(new PeerConnection(`omb-${(counter += 1)}`, { iceServers: [] })),
  };
};
