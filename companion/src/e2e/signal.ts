// Carrier signalling inside the end-to-end session. After the Noise handshake every plaintext that starts with
// SIGNAL_VERSION is a control message for the carrier layer and NEVER reaches yamux; every other plaintext starts
// with yamux VERSION (0x00). Signalling therefore rides the same authenticated, encrypted WebSocket as the session
// itself: no account, no signal server, nothing a relay can read or forge.
export const SIGNAL_VERSION = 0x02;
export const MAX_SIGNAL_BYTES = 16 * 1024;
const MAX_SDP_BYTES = 12 * 1024;

/** Phone and computer exchange these inside the session. Roles are fixed: the phone asks, the computer answers. */
export type SignalMessage =
  /** Phone → computer: here is my offer (private host candidates only). */
  | { t: "webrtc.offer"; sdp: string }
  /** Computer → phone. */
  | { t: "webrtc.answer"; sdp: string }
  /** Either side: one trickled ICE candidate for the negotiation in progress (private host addresses only). */
  | { t: "webrtc.candidate"; candidate: string; mid: string }
  /** Computer → phone, on the WebSocket: my side of the DataChannel reports open too. */
  | { t: "webrtc.ready" }
  /** Phone → computer, sent on the old carrier after both sides saw the DataChannel open: this is my last record on it. */
  | { t: "webrtc.switch" }
  /** Computer → phone, sent on the old carrier after it read switch: this is my last record on it. */
  | { t: "webrtc.switched" }
  /** Either side abandons a negotiation that has not switched yet; the session stays on its current carrier. */
  | { t: "webrtc.cancel" }
  /** Computer → phone: cannot offer right now (no WebRTC implementation, negotiation failed). Stay on WebSocket. */
  | { t: "webrtc.reject"; reason: string };

const TYPES = new Set(["webrtc.offer", "webrtc.answer", "webrtc.candidate", "webrtc.ready", "webrtc.switch", "webrtc.switched", "webrtc.cancel", "webrtc.reject"]);

export function encodeSignal(message: SignalMessage): Buffer {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const out = Buffer.allocUnsafe(1 + json.length);
  out[0] = SIGNAL_VERSION;
  json.copy(out, 1);
  if (out.length > MAX_SIGNAL_BYTES) throw new Error("signal message too large");
  return out;
}

/** Null for anything that is not a well-formed signalling plaintext. Never throws. */
export function decodeSignal(plaintext: Uint8Array): SignalMessage | null {
  if (plaintext.length < 2 || plaintext[0] !== SIGNAL_VERSION || plaintext.length > MAX_SIGNAL_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(plaintext.buffer, plaintext.byteOffset + 1, plaintext.byteLength - 1).toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value.t !== "string" || !TYPES.has(value.t)) return null;
  if (value.t === "webrtc.offer" || value.t === "webrtc.answer") {
    if (typeof value.sdp !== "string" || value.sdp.length === 0 || Buffer.byteLength(value.sdp) > MAX_SDP_BYTES) return null;
    return { t: value.t, sdp: value.sdp };
  }
  if (value.t === "webrtc.candidate") {
    if (typeof value.candidate !== "string" || !/^a=candidate:[ -~]{10,500}$/.test(value.candidate)) return null;
    if (typeof value.mid !== "string" || !/^[0-9A-Za-z_-]{1,16}$/.test(value.mid)) return null;
    return { t: value.t, candidate: value.candidate, mid: value.mid };
  }
  if (value.t === "webrtc.reject") return { t: value.t, reason: typeof value.reason === "string" ? value.reason.slice(0, 64) : "refused" };
  return { t: value.t as "webrtc.ready" | "webrtc.switch" | "webrtc.switched" | "webrtc.cancel" };
}
