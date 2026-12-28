// GW-604 host-side epoch fencing: the optional payload1.gw declaration a web gateway carries, and the
// control-plane signature that binds one epoch to one device and one sandbox. Wire spec:
// companion/src/e2e/README.md, "Host-side epoch fencing".
import { sign, verify, type KeyObject } from "node:crypto";

import { b64u, ed25519PublicKey, fromB64u } from "./credentials.ts";

export const GATEWAY_FENCE_CONTEXT = "omb-gw-fence.v1";
export const GATEWAY_SIGNATURE_BYTES = 64;
export const GATEWAY_KEY_BYTES = 32;

/** Optional payload1.gw: the control-plane epoch and its Ed25519 signature (strict b64u, 64 bytes). */
export interface GatewayDeclaration {
  e: number;
  s: string;
}

/** What the host keeps per web-gateway device: the sandbox the signature must name, and the highest epoch it has
 * accepted. Persisted with the device so a restart keeps fencing. */
export interface GatewayFenceBinding {
  sandboxId: string;
  highWaterEpoch: number;
}

/** Control-plane public keys trusted to sign payload1.gw; raw 32-byte Ed25519 keys. */
export interface GatewayFenceOptions {
  readonly trustedKeys: readonly Uint8Array[];
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Device and sandbox identifiers are bounded printable UTF-8, so the signed context has one spelling. */
export const isGatewayBindingId = (value: unknown): value is string =>
  typeof value === "string" && ID_PATTERN.test(value);

const lengthPrefix = (bytes: Buffer): Buffer => {
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
};

/** Exact bytes a control-plane signature covers:
 * `"omb-gw-fence.v1" ‖ 0x00 ‖ u32be(len(deviceId)) ‖ deviceId ‖ u32be(len(sandboxId)) ‖ sandboxId ‖ u64be(epoch)`. */
export function gatewayFenceMessage(deviceId: string, sandboxId: string, epoch: number): Buffer {
  if (!isGatewayBindingId(deviceId) || !isGatewayBindingId(sandboxId)) throw new Error("gateway fence: bad identifier");
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("gateway fence: bad epoch");
  const epochBytes = Buffer.allocUnsafe(8);
  epochBytes.writeBigUInt64BE(BigInt(epoch), 0);
  return Buffer.concat([
    Buffer.from(GATEWAY_FENCE_CONTEXT, "utf8"),
    Buffer.from([0]),
    lengthPrefix(Buffer.from(deviceId, "utf8")),
    lengthPrefix(Buffer.from(sandboxId, "utf8")),
    epochBytes,
  ]);
}

/** Mints the declaration the control plane hands to one sandbox for one epoch. */
export function signGatewayFenceDeclaration(
  fields: { deviceId: string; sandboxId: string; epoch: number },
  signingKey: KeyObject,
): GatewayDeclaration {
  const message = gatewayFenceMessage(fields.deviceId, fields.sandboxId, fields.epoch);
  return { e: fields.epoch, s: b64u(sign(null, message, signingKey)) };
}

export type GatewayFenceFailure = "missing" | "malformed" | "signature";
export type GatewayFenceCheck = { ok: true } | { ok: false; reason: GatewayFenceFailure };

/** True when `s` signs the context, expected device, expected sandbox and epoch under one trusted key. */
export function verifyGatewayFenceDeclaration(
  declaration: GatewayDeclaration | undefined,
  expected: { deviceId: string; sandboxId: string },
  trustedKeys: readonly Uint8Array[],
): GatewayFenceCheck {
  if (declaration === undefined) return { ok: false, reason: "missing" };
  if (!Number.isSafeInteger(declaration.e) || declaration.e < 1) return { ok: false, reason: "malformed" };
  const signature = typeof declaration.s === "string" ? fromB64u(declaration.s) : null;
  if (!signature || signature.length !== GATEWAY_SIGNATURE_BYTES) return { ok: false, reason: "malformed" };
  if (!isGatewayBindingId(expected.deviceId) || !isGatewayBindingId(expected.sandboxId)) {
    return { ok: false, reason: "malformed" };
  }
  const message = gatewayFenceMessage(expected.deviceId, expected.sandboxId, declaration.e);
  for (const key of trustedKeys) {
    if (key.length !== GATEWAY_KEY_BYTES) continue;
    try {
      if (verify(null, message, ed25519PublicKey(key), signature)) return { ok: true };
    } catch {
      // Not a usable key; try the next trusted one.
    }
  }
  return { ok: false, reason: "signature" };
}

/** Operator setting: comma-separated b64u raw 32-byte Ed25519 public keys. Throws on any malformed entry so a
 * typo cannot silently leave fencing unconfigured. */
export function parseGatewayTrustedKeys(text: string): Uint8Array[] {
  const keys: Uint8Array[] = [];
  for (const entry of text.split(",").map((value) => value.trim()).filter(Boolean)) {
    const raw = fromB64u(entry);
    if (!raw || raw.length !== GATEWAY_KEY_BYTES) throw new Error("gateway fencing: trusted key is not 32 b64u bytes");
    keys.push(new Uint8Array(raw));
  }
  return keys;
}
