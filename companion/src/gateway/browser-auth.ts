// Authorization for browsers at the web gateway: the control plane signs a short-lived JWT bound to this
// gateway's identityId, and the gateway refuses every request that does not present a valid one.
// Identity headers such as X-Forwarded-User, X-User and X-Auth-Request-* are ignored on purpose, and the socket
// address is never consulted. The verification key is local configuration: no JWKS fetch happens here.
import { createPublicKey, type KeyObject } from "node:crypto";
import type { webcrypto } from "node:crypto";
import { errors, jwtVerify, type CryptoKey as JoseCryptoKey, type JWK, type JWSAlgorithm, type JWTPayload } from "jose";

export const MAX_CREDENTIAL_CHARS = 8192;
export const MAX_SUBJECT_CHARS = 256;
export const MAX_TENANT_CHARS = 64;
export const MAX_TOKEN_ID_CHARS = 128;
export const MAX_ISSUER_CHARS = 512;

/** Asymmetric JWS algorithms a gateway may be configured to accept. `none` and HS* are deliberately absent. */
export const ASYMMETRIC_JWS_ALGORITHMS = [
  "EdDSA",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "RS256",
  "RS384",
  "RS512",
] as const satisfies readonly JWSAlgorithm[];

export type BrowserAuthAlgorithm = (typeof ASYMMETRIC_JWS_ALGORITHMS)[number];

export const DEFAULT_BROWSER_AUTH_ALGORITHMS: readonly BrowserAuthAlgorithm[] = Object.freeze(["EdDSA", "ES256"]);

/** Stable internal reason codes. They are for logs and tests, never for a response body. */
export const AUTH_REASON = {
  missingToken: "missing_token",
  malformedToken: "malformed_token",
  algorithmNotAllowed: "algorithm_not_allowed",
  signatureInvalid: "signature_invalid",
  issuerInvalid: "issuer_invalid",
  audienceInvalid: "audience_invalid",
  tokenExpired: "token_expired",
  tokenNotYetValid: "token_not_yet_valid",
  tokenTooOld: "token_too_old",
  claimsInvalid: "claims_invalid",
  subjectInvalid: "subject_invalid",
  tenantInvalid: "tenant_invalid",
  tenantMismatch: "tenant_mismatch",
  verificationFailed: "verification_failed",
} as const;

export type BrowserAuthFailureReason = (typeof AUTH_REASON)[keyof typeof AUTH_REASON];

/** The verified fields the gateway keeps. The raw credential is never part of a result. */
export interface BrowserAuthClaims {
  /** Browser subject (`sub`). */
  readonly sub: string;
  /** Tenant (`tid`). */
  readonly tid: string;
  /** The audience entry that matched this gateway's configured `identityId`. */
  readonly identityId: string;
  readonly iss: string;
  /** Seconds since the Unix epoch. */
  readonly exp: number;
  readonly iat?: number;
  readonly nbf?: number;
  readonly jti?: string;
}

export interface BrowserAuthSuccess {
  readonly ok: true;
  readonly claims: BrowserAuthClaims;
}

export interface BrowserAuthFailure {
  readonly ok: false;
  /** 401 for a missing or invalid token, 403 for an authentic token that belongs to another identity or tenant. */
  readonly status: 401 | 403;
  readonly reason: BrowserAuthFailureReason;
}

export type BrowserAuthResult = BrowserAuthSuccess | BrowserAuthFailure;

/** Control-plane verification key material: a PEM SPKI, a public JWK, a Node KeyObject or a WebCrypto public key. */
export type BrowserAuthPublicKey = string | JWK | KeyObject | JoseCryptoKey;

export interface BrowserAuthOptions {
  /** Expected control-plane issuer, or several when issuers change over time. `iss` must equal one of them. */
  readonly issuer: string | readonly string[];
  /** This gateway's identity; the token's `aud` must contain it. */
  readonly identityId: string;
  /** Control-plane signing public key. Symmetric keys and private keys are refused at creation. */
  readonly publicKey: BrowserAuthPublicKey;
  /** Accepted JWS algorithms. Defaults to EdDSA and ES256; only asymmetric algorithms can be listed. */
  readonly algorithms?: readonly BrowserAuthAlgorithm[];
  /** Allowed clock skew for `exp`, `nbf` and `maxTokenAge`, in seconds. Default 0. */
  readonly clockTolerance?: number;
  /** Maximum seconds since `iat`; when set, `iat` is required. */
  readonly maxTokenAge?: number;
  /** When set, a token whose `tid` differs is an authentic credential from another tenant: 403. */
  readonly tenant?: string;
  /** Cookie name to read the credential from when no Authorization header is present. Off unless set. */
  readonly cookieName?: string;
}

export type BrowserCredentialHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

export interface CredentialReadOptions {
  /** Cookie name carrying the credential, e.g. "omb_gw". */
  readonly cookieName?: string;
}

export interface BrowserAuthenticator {
  /** Verifies one raw credential string; it never sees request headers. */
  verify(credential: string): Promise<BrowserAuthResult>;
  /** Reads only `Authorization: Bearer` (and the configured cookie, if any) from headers, then verifies it. */
  authenticate(headers: BrowserCredentialHeaders): Promise<BrowserAuthResult>;
}

export interface BrowserAuthFailureResponse {
  readonly status: 401 | 403;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export const AUTH_CHALLENGE = 'Bearer realm="openmausbot-web-gateway"';

const AUTH_FAILURE_BODY = '{"error":"unauthorized"}';

/** The one body every refused request gets, whatever the internal reason was. */
export function unauthorizedBody(): string {
  return AUTH_FAILURE_BODY;
}

/** Fixed HTTP response for a failed verification. The body and headers never name the internal reason. */
export function toAuthFailureResponse(failure: BrowserAuthFailure): BrowserAuthFailureResponse {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (failure.status === 401) headers["www-authenticate"] = AUTH_CHALLENGE;
  return { status: failure.status, headers, body: AUTH_FAILURE_BODY };
}

const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isVisibleToken(value: string): boolean {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code >= 0x7f) return false;
  }
  return true;
}

function validClaimText(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max || hasControl(value)) return null;
  if (value.trim().length === 0) return null;
  return value;
}

function validCookieName(value: unknown): string {
  if (typeof value !== "string" || !COOKIE_NAME_PATTERN.test(value)) {
    throw new Error("browser auth: cookieName is not a valid cookie name");
  }
  return value;
}

function headerValues(headers: BrowserCredentialHeaders, name: string): string[] | undefined {
  let values: string[] | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    values ??= [];
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") values.push(entry);
      }
    }
  }
  return values;
}

function parseBearer(header: string): string | null {
  const trimmed = header.trim();
  const scheme = "Bearer";
  if (trimmed.length <= scheme.length || trimmed.slice(0, scheme.length).toLowerCase() !== "bearer") return null;
  const rest = trimmed.slice(scheme.length);
  if (rest[0] !== " " && rest[0] !== "\t") return null;
  const token = rest.trim();
  return isVisibleToken(token) ? token : null;
}

function cookieValue(header: string, name: string): string | null {
  for (const pair of header.split(";")) {
    const equals = pair.indexOf("=");
    if (equals === -1 || pair.slice(0, equals).trim() !== name) continue;
    let value = pair.slice(equals + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    return isVisibleToken(value) ? value : null;
  }
  return null;
}

/**
 * Reads a browser credential from request headers. Only `Authorization: Bearer <jwt>` and, when configured, the
 * named cookie are read; `X-Forwarded-User`, `X-User`, `X-Auth-Request-*` and every other header are ignored.
 */
export function readBrowserCredential(headers: BrowserCredentialHeaders, options: CredentialReadOptions = {}): string | null {
  if (headers === null || typeof headers !== "object") return null;
  const authorization = headerValues(headers, "authorization");
  if (authorization !== undefined) {
    if (authorization.length !== 1) return null;
    const token = parseBearer(authorization[0]);
    return token !== null && token.length <= MAX_CREDENTIAL_CHARS ? token : null;
  }
  if (options.cookieName === undefined) return null;
  const cookies = headerValues(headers, "cookie");
  if (cookies === undefined) return null;
  const token = cookieValue(cookies.join("; "), options.cookieName);
  return token !== null && token.length <= MAX_CREDENTIAL_CHARS ? token : null;
}

function normalizeIssuers(input: string | readonly string[]): readonly string[] {
  const list = typeof input === "string" ? [input] : Array.isArray(input) ? [...input] : [];
  if (list.length === 0) throw new Error("browser auth: issuer must name at least one issuer");
  const issuers: string[] = [];
  for (const issuer of list) {
    if (typeof issuer !== "string" || issuer.trim().length === 0 || issuer.length > MAX_ISSUER_CHARS || hasControl(issuer)) {
      throw new Error("browser auth: issuer is not a valid string");
    }
    if (!issuers.includes(issuer)) issuers.push(issuer);
  }
  return issuers;
}

const ALGORITHM_SET: ReadonlySet<string> = new Set(ASYMMETRIC_JWS_ALGORITHMS);

function normalizeAlgorithms(input: readonly BrowserAuthAlgorithm[] | undefined): readonly BrowserAuthAlgorithm[] {
  if (input === undefined) return DEFAULT_BROWSER_AUTH_ALGORITHMS;
  if (!Array.isArray(input) || input.length === 0) throw new Error("browser auth: algorithms must not be empty");
  const algorithms: BrowserAuthAlgorithm[] = [];
  for (const algorithm of input) {
    if (typeof algorithm !== "string" || !ALGORITHM_SET.has(algorithm)) {
      throw new Error("browser auth: algorithms may only contain asymmetric JWS algorithms");
    }
    const allowed = algorithm as BrowserAuthAlgorithm;
    if (!algorithms.includes(allowed)) algorithms.push(allowed);
  }
  return algorithms;
}

function isNodeKeyObject(value: object): value is KeyObject {
  const candidate = value as { type?: unknown; export?: unknown };
  return typeof candidate.type === "string" && typeof candidate.export === "function";
}

function isJwkObject(value: object): value is JWK {
  return typeof (value as { kty?: unknown }).kty === "string";
}

function isWebCryptoKey(value: object): value is JoseCryptoKey {
  const candidate = value as { type?: unknown; algorithm?: { name?: unknown } };
  return (
    typeof candidate.type === "string" &&
    typeof candidate.algorithm === "object" &&
    candidate.algorithm !== null &&
    typeof candidate.algorithm.name === "string"
  );
}

function normalizePublicKey(input: BrowserAuthPublicKey): KeyObject | JoseCryptoKey {
  if (typeof input === "string") {
    let key: KeyObject;
    try {
      key = createPublicKey(input);
    } catch {
      throw new Error("browser auth: publicKey is not a valid PEM public key");
    }
    if (key.type !== "public") throw new Error("browser auth: publicKey must be a public key");
    return key;
  }
  if (typeof input !== "object" || input === null) throw new Error("browser auth: publicKey is missing");
  if (isNodeKeyObject(input)) {
    if (input.type !== "public") throw new Error("browser auth: publicKey must be a public key");
    return input;
  }
  if (isJwkObject(input)) {
    if (input.kty === "oct") throw new Error("browser auth: publicKey must be an asymmetric public key");
    if (input.d !== undefined || input.priv !== undefined) throw new Error("browser auth: publicKey must be a public JWK");
    let key: KeyObject;
    try {
      key = createPublicKey({ key: input as unknown as webcrypto.JsonWebKey, format: "jwk" });
    } catch {
      throw new Error("browser auth: publicKey is not a valid public JWK");
    }
    if (key.type !== "public") throw new Error("browser auth: publicKey must be a public key");
    return key;
  }
  if (isWebCryptoKey(input)) {
    if (input.type !== "public" || input.algorithm.name === "HMAC") {
      throw new Error("browser auth: publicKey must be an asymmetric public key");
    }
    return input;
  }
  throw new Error("browser auth: publicKey is not a supported public key");
}

function fail(status: 401 | 403, reason: BrowserAuthFailureReason): BrowserAuthFailure {
  return { ok: false, status, reason };
}

function failureFromJose(error: unknown): BrowserAuthFailure {
  const record = (error !== null && typeof error === "object" ? error : {}) as { code?: unknown; claim?: unknown };
  const code = typeof record.code === "string" ? record.code : error instanceof errors.JOSEError ? error.code : "";
  const claim = typeof record.claim === "string" ? record.claim : "";
  switch (code) {
    case "ERR_JOSE_ALG_NOT_ALLOWED":
    case "ERR_JOSE_NOT_SUPPORTED":
      return fail(401, AUTH_REASON.algorithmNotAllowed);
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return fail(401, AUTH_REASON.signatureInvalid);
    case "ERR_JWT_EXPIRED":
      return claim === "iat" ? fail(401, AUTH_REASON.tokenTooOld) : fail(401, AUTH_REASON.tokenExpired);
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      switch (claim) {
        case "iss":
          return fail(401, AUTH_REASON.issuerInvalid);
        case "aud":
          return fail(401, AUTH_REASON.audienceInvalid);
        case "sub":
          return fail(401, AUTH_REASON.subjectInvalid);
        case "tid":
          return fail(401, AUTH_REASON.tenantInvalid);
        case "nbf":
          return fail(401, AUTH_REASON.tokenNotYetValid);
        default:
          return fail(401, AUTH_REASON.claimsInvalid);
      }
    case "ERR_JWS_INVALID":
    case "ERR_JWT_INVALID":
      return fail(401, AUTH_REASON.malformedToken);
    default:
      return fail(401, AUTH_REASON.verificationFailed);
  }
}

function audienceMatches(aud: unknown, identityId: string): boolean {
  if (typeof aud === "string") return aud === identityId;
  if (!Array.isArray(aud)) return false;
  let matched = false;
  for (const entry of aud) {
    if (typeof entry !== "string") return false;
    if (entry === identityId) matched = true;
  }
  return matched;
}

export function createBrowserAuthenticator(options: BrowserAuthOptions): BrowserAuthenticator {
  if (options === null || typeof options !== "object") throw new Error("browser auth: options are required");
  const issuers = normalizeIssuers(options.issuer);
  if (typeof options.identityId !== "string" || !IDENTITY_PATTERN.test(options.identityId)) {
    throw new Error("browser auth: identityId is not a valid identity");
  }
  const identityId = options.identityId;
  const algorithms = normalizeAlgorithms(options.algorithms);
  const key = normalizePublicKey(options.publicKey);
  const clockTolerance = options.clockTolerance ?? 0;
  if (typeof clockTolerance !== "number" || !Number.isFinite(clockTolerance) || clockTolerance < 0) {
    throw new Error("browser auth: clockTolerance must be a non-negative number of seconds");
  }
  const maxTokenAge = options.maxTokenAge;
  if (maxTokenAge !== undefined && (typeof maxTokenAge !== "number" || !Number.isFinite(maxTokenAge) || maxTokenAge <= 0)) {
    throw new Error("browser auth: maxTokenAge must be a positive number of seconds");
  }
  const tenant = options.tenant === undefined ? undefined : validClaimText(options.tenant, MAX_TENANT_CHARS);
  if (options.tenant !== undefined && tenant === null) throw new Error("browser auth: tenant is not a valid string");
  const cookieName = options.cookieName === undefined ? undefined : validCookieName(options.cookieName);

  const verifyOptions = {
    issuer: [...issuers],
    algorithms: [...algorithms],
    clockTolerance,
    ...(maxTokenAge !== undefined ? { maxTokenAge } : {}),
    requiredClaims: ["iss", "aud", "sub", "exp", "tid"],
  };

  const verify = async (credential: string): Promise<BrowserAuthResult> => {
    if (typeof credential !== "string" || credential.length === 0) return fail(401, AUTH_REASON.missingToken);
    if (credential.length > MAX_CREDENTIAL_CHARS || !isVisibleToken(credential)) return fail(401, AUTH_REASON.malformedToken);
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(credential, key, verifyOptions));
    } catch (error) {
      return failureFromJose(error);
    }
    const sub = validClaimText(payload.sub, MAX_SUBJECT_CHARS);
    if (sub === null) return fail(401, AUTH_REASON.subjectInvalid);
    const tid = validClaimText(payload.tid, MAX_TENANT_CHARS);
    if (tid === null) return fail(401, AUTH_REASON.tenantInvalid);
    if (tenant !== undefined && tid !== tenant) return fail(403, AUTH_REASON.tenantMismatch);
    if (!audienceMatches(payload.aud, identityId)) return fail(401, AUTH_REASON.audienceInvalid);
    const jti = payload.jti === undefined ? undefined : validClaimText(payload.jti, MAX_TOKEN_ID_CHARS);
    if (jti === null) return fail(401, AUTH_REASON.claimsInvalid);
    if (typeof payload.iss !== "string" || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return fail(401, AUTH_REASON.claimsInvalid);
    }
    const claims: BrowserAuthClaims = {
      sub,
      tid,
      identityId,
      iss: payload.iss,
      exp: payload.exp,
      ...(typeof payload.iat === "number" ? { iat: payload.iat } : {}),
      ...(typeof payload.nbf === "number" ? { nbf: payload.nbf } : {}),
      ...(jti !== undefined ? { jti } : {}),
    };
    return { ok: true, claims };
  };

  const authenticate = async (headers: BrowserCredentialHeaders): Promise<BrowserAuthResult> => {
    const credential = readBrowserCredential(headers, cookieName === undefined ? {} : { cookieName });
    if (credential === null) return fail(401, AUTH_REASON.missingToken);
    return verify(credential);
  };

  return { verify, authenticate };
}