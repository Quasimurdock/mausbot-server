// A WebRTC DataChannel underneath the existing end-to-end session. Nothing above changes: pairing, device tokens,
// Noise and yamux stay as they are; the session merely moves its records onto the DataChannel once it is open.
//
// Roles. The phone offers, the computer answers. All signalling travels as control records inside the Noise session
// (see signal.ts) on the carrier that is active at the time — first the WebSocket, which is the only carrier that
// exists before the switch.
//
// Switch barrier (records are a strictly ordered, nonce-numbered stream, so both sides must change carrier at
// exactly the same point):
//   phone: ...records on WS, webrtc.switch on WS, then writes on DC. Keeps reading WS until webrtc.switched.
//   computer: reads WS records ... then webrtc.switch. All phone records are now in. Writes ...records on WS,
//             webrtc.switched on WS, then writes on DC. Reads DC from the moment it read switch.
// A DC record can overtake the last WS records on the other path, so the receiver buffers DC records until the
// barrier message has arrived. If the DataChannel never opens, nothing was switched: the session stays on WS.
import { SEND_BUFFER_HIGH, type E2ESession, type RecordTransport } from "./session.ts";
import type { SignalMessage } from "./signal.ts";
import { loadNodeDataChannel } from "./webrtc-ndc.ts";
import { isPrivateCandidateLine } from "./webrtc-werift.ts";
import { loadWerift } from "./webrtc-werift.ts";

export const CARRIER_LABEL = "e2e";
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;
const DRAIN_POLL_MS = 5;

/** The slice of a WebRTC DataChannel this layer needs. Any platform SDK (browser, react-native-webrtc, native) maps to it. */
export interface CarrierChannel {
  readonly label: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((data: Uint8Array) => void) | null;
  onclose: (() => void) | null;
}

/** The slice of an RTCPeerConnection this layer needs. Implementations that gather after the SDP (trickle) emit candidates through onLocalCandidate; those that put them in the SDP may omit it. */
export interface CarrierPeer {
  createChannel(label: string): CarrierChannel;
  /** The answerer hears the offered channel. */
  onChannel(handler: (channel: CarrierChannel) => void): void;
  /** Gathers local candidates, resolves with the local SDP reduced to private host candidates. */
  offer(): Promise<string>;
  /** Sets the remote offer, gathers, resolves with the local answer SDP (private host candidates only). */
  answer(offerSdp: string): Promise<string>;
  acceptAnswer(answerSdp: string): Promise<void>;
  /** Local ICE candidates as they are found. Only private host candidates are ever emitted. */
  onLocalCandidate?(handler: (candidate: string, mid: string) => void): void;
  addRemoteCandidate?(candidate: string, mid: string): void;
  close(): void;
}

export interface CarrierProvider {
  createPeer(): Promise<CarrierPeer>;
}

/** Loads a WebRTC implementation; tests inject their own. */
export type CarrierLoader = () => Promise<CarrierProvider>;

/** node-datachannel (libdatachannel) when installed, otherwise werift. Both are optional; without either the offer is refused. */
export const loadDefaultCarrier: CarrierLoader = async () => {
  try {
    return await loadNodeDataChannel();
  } catch {
    return loadWerift();
  }
};

export interface CarrierOptions {
  load?: CarrierLoader;
  attemptTimeoutMs?: number;
  onPhase?: (phase: CarrierPhase) => void;
  /** Why an attempt ended without switching (never thrown, never logged with secrets). */
  onError?: (error: unknown) => void;
}

/** ws → negotiating → switching → dc. "failed" means the attempt ended and the session stayed on the WebSocket. */
export type CarrierPhase = "ws" | "negotiating" | "switching" | "dc" | "failed";

/** A DataChannel as the session's record transport. */
export function channelTransport(channel: CarrierChannel): RecordTransport {
  return {
    send: (message) => channel.send(message),
    close: () => {
      try {
        channel.close();
      } catch {
        /* already closed */
      }
    },
    get bufferedAmount() {
      return channel.bufferedAmount;
    },
    onceDrained(listener) {
      const check = () => {
        if (channel.readyState !== "open") {
          // A closed channel never drains; answer on a later turn, as the WebSocket transport does.
          setTimeout(listener, DRAIN_POLL_MS).unref?.();
          return;
        }
        if (channel.bufferedAmount <= SEND_BUFFER_HIGH / 4) listener();
        else setTimeout(check, DRAIN_POLL_MS).unref?.();
      };
      check();
    },
  };
}

/** The phone side. Call once; it never throws and never blocks the existing WebSocket route. */
export function upgradePhoneToWebRtc(session: E2ESession<never>, options: CarrierOptions = {}): void {
  const timeout = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  let phase: CarrierPhase = "ws";
  let stopped = false;
  let peer: CarrierPeer | null = null;
  let channel: CarrierChannel | null = null;
  let activeTransport: RecordTransport | null = null;
  let pending: Uint8Array[] = [];
  let channelOpen = false;
  let hostReady = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const set = (next: CarrierPhase) => {
    if (stopped) return;
    phase = next;
    options.onPhase?.(next);
  };
  const negotiating = () => !stopped && phase === "negotiating";
  const switching = () => !stopped && phase === "switching";
  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  /** The barrier may start only when both ends report the DataChannel open: one side open is not enough. */
  const switchIfBothReady = () => {
    if (!channelOpen || !hostReady || !negotiating() || !channel) return;
    activeTransport = channelTransport(channel);
    set("switching");
    session.sendSignal({ t: "webrtc.switch" });
    session.rebind(activeTransport);
  };
  /** Releases the attempt's timer, channel and peer. The session stays on the WebSocket unless phase is switching/dc. */
  const discard = () => {
    stopTimer();
    const ch = channel;
    channel = null;
    if (ch) {
      ch.onopen = null;
      ch.onmessage = null;
      ch.onclose = null;
      try {
        ch.close();
      } catch {
        /* nothing to release */
      }
    }
    const old = peer;
    peer = null;
    activeTransport = null;
    pending = [];
    channelOpen = false;
    hostReady = false;
    try {
      old?.close();
    } catch {
      /* nothing to release */
    }
  };

  session.onSignal((message: SignalMessage) => {
    if (message.t === "webrtc.reject") {
      if (negotiating()) {
        discard();
        set("failed");
      }
      return;
    }
    if (message.t === "webrtc.candidate") {
      if (negotiating()) peer?.addRemoteCandidate?.(message.candidate, message.mid);
      return;
    }
    if (message.t === "webrtc.answer") {
      if (!negotiating() || !peer) return;
      peer.acceptAnswer(message.sdp).catch((error: unknown) => {
        if (!negotiating()) return;
        options.onError?.(error);
        discard();
        set("failed");
        session.sendSignal({ t: "webrtc.cancel" });
      });
      return;
    }
    if (message.t === "webrtc.ready") {
      if (negotiating()) {
        hostReady = true;
        switchIfBothReady();
      }
      return;
    }
    if (message.t === "webrtc.switched" && switching()) {
      stopTimer();
      set("dc");
      const buffered = pending;
      pending = [];
      for (const data of buffered) session.receive(data, true);
    }
  });

  const begin = async () => {
    if (phase !== "ws" || session.state !== "open") return;
    set("negotiating");
    timer = setTimeout(() => {
      if (stopped) return;
      if (phase === "negotiating") {
        discard();
        set("failed");
        session.sendSignal({ t: "webrtc.cancel" });
      } else if (phase === "switching") {
        // Outbound already moved to the DataChannel that never delivered the barrier: the session cannot stay.
        session.transportClosed(1006, activeTransport ?? undefined);
      }
    }, timeout);
    timer.unref?.();
    try {
      const provider = await (options.load ?? loadDefaultCarrier)();
      if (!negotiating()) return;
      const created = await provider.createPeer();
      if (!negotiating()) {
        created.close();
        return;
      }
      peer = created;
      created.onLocalCandidate?.((candidate, mid) => {
        if (negotiating() || switching()) session.sendSignal({ t: "webrtc.candidate", candidate, mid });
      });
      const ch = created.createChannel(CARRIER_LABEL);
      channel = ch;
      ch.onmessage = (data) => {
        if (channel !== ch || stopped) return;
        if (phase === "dc") session.receive(data, true);
        else if (phase === "negotiating" || phase === "switching") pending.push(data);
      };
      ch.onclose = () => {
        if (channel !== ch || stopped) return;
        if (phase === "dc" || phase === "switching") session.transportClosed(1006, activeTransport ?? undefined);
        else if (phase === "negotiating") {
          discard();
          set("failed");
        }
      };
      ch.onopen = () => {
        if (channel !== ch || stopped) return;
        channelOpen = true;
        switchIfBothReady();
      };
      const sdp = await created.offer();
      if (!negotiating()) return;
      session.sendSignal({ t: "webrtc.offer", sdp });
    } catch (error) {
      if (!negotiating()) return;
      options.onError?.(error);
      discard();
      set("failed");
      session.sendSignal({ t: "webrtc.cancel" });
    }
  };

  void session.closed.then(() => {
    stopped = true;
    discard();
  });
  if (session.state === "open") void begin();
  else void session.ready.then(begin, () => {});
}

/** The computer side: listens for an offer on a session that is already authenticated and open. */
export function acceptWebRtcOnComputer<Id>(session: E2ESession<Id>, options: CarrierOptions = {}): void {
  const timeout = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  let phase: "idle" | "negotiating" | "switching" | "dc" = "idle";
  let peer: CarrierPeer | null = null;
  let channel: CarrierChannel | null = null;
  let activeTransport: RecordTransport | null = null;
  let pending: Uint8Array[] = [];
  const earlyCandidates: Array<{ candidate: string; mid: string }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const discard = () => {
    stopTimer();
    const old = peer;
    peer = null;
    channel = null;
    pending = [];
    earlyCandidates.length = 0;
    if (phase !== "dc") phase = "idle";
    try {
      old?.close();
    } catch {
      /* nothing to release */
    }
  };
  const report = (next: CarrierPhase) => options.onPhase?.(next);
  const negotiating = () => phase === "negotiating";

  const respond = async (offerSdp: string) => {
    phase = "negotiating";
    report("negotiating");
    timer = setTimeout(() => {
      if (!negotiating()) return;
      discard();
      session.sendSignal({ t: "webrtc.reject", reason: "timeout" });
    }, timeout);
    timer.unref?.();
    try {
      const provider = await (options.load ?? loadDefaultCarrier)();
      if (!negotiating()) return;
      const created = await provider.createPeer();
      if (!negotiating()) {
        created.close();
        return;
      }
      peer = created;
      created.onLocalCandidate?.((candidate, mid) => {
        if (negotiating()) session.sendSignal({ t: "webrtc.candidate", candidate, mid });
      });
      for (const { candidate, mid } of earlyCandidates.splice(0)) created.addRemoteCandidate?.(candidate, mid);
      created.onChannel((ch) => {
        if (channel !== null || phase === "idle") {
          ch.close();
          return;
        }
        channel = ch;
        ch.onmessage = (data) => {
          if (channel !== ch) return;
          if (phase === "dc") session.receive(data, true);
          else pending.push(data);
        };
        ch.onclose = () => {
          if (channel !== ch) return;
          if (phase === "switching" || phase === "dc") session.transportClosed(1006, activeTransport ?? undefined);
          else if (phase === "negotiating") discard();
        };
        // Both ends must see the channel open before the barrier: a DataChannel that is open on one side is not yet
        // able to carry the other side's first records. The phone waits for this ready on the WebSocket.
        let announced = false;
        const announce = () => {
          if (announced || channel !== ch || !negotiating()) return;
          announced = true;
          session.sendSignal({ t: "webrtc.ready" });
        };
        ch.onopen = announce;
        if (ch.readyState === "open") announce();
      });
      const sdp = await created.answer(offerSdp);
      if (!negotiating()) return;
      session.sendSignal({ t: "webrtc.answer", sdp });
    } catch (error) {
      if (!negotiating()) return;
      options.onError?.(error);
      discard();
      session.sendSignal({ t: "webrtc.reject", reason: "failed" });
    }
  };

  session.onSignal((message: SignalMessage) => {
    if (message.t === "webrtc.candidate") {
      if (!negotiating() || isPrivateCandidateLine(message.candidate) !== true) return;
      if (peer) peer.addRemoteCandidate?.(message.candidate, message.mid);
      else earlyCandidates.push({ candidate: message.candidate, mid: message.mid });
      return;
    }
    if (message.t === "webrtc.offer") {
      if (phase === "idle") void respond(message.sdp);
      return;
    }
    if (message.t === "webrtc.cancel") {
      if (phase === "negotiating") discard();
      return;
    }
    if (message.t === "webrtc.switch") {
      if (phase !== "negotiating" || !channel || !peer) return;
      phase = "switching";
      stopTimer();
      // webrtc.switched is the last record on the WebSocket; then the session writes on the DataChannel.
      session.sendSignal({ t: "webrtc.switched" });
      activeTransport = channelTransport(channel);
      session.rebind(activeTransport);
      phase = "dc";
      report("dc");
      const buffered = pending;
      pending = [];
      for (const data of buffered) session.receive(data, true);
    }
  });

  void session.closed.then(() => {
    stopTimer();
    const old = peer;
    peer = null;
    channel = null;
    try {
      old?.close();
    } catch {
      /* already gone */
    }
  });
  if (session.state === "closed") session.onSignal(null);
}
