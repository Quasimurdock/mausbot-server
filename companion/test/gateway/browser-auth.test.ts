import { createHmac, generateKeyPairSync, type KeyObject } from "node:crypto";
import { exportJWK, SignJWT, type JWSAlgorithm, type JWTPayload } from "jose";
import { describe, expect, it } from "vitest";

import {
  AUTH_CHALLENGE,
  AUTH_REASON,
  createBrowserAuthenticator,
  DEFAULT_BROWSER_AUTH_ALGORITHMS,
  MAX_SUBJECT_CHARS,
  MAX_TENANT_CHARS,
  readBrowserCredential,
  toAuthFailureResponse,
  unauthorizedBody,
  type BrowserAuthOptions,
  type BrowserAuthResult,
} from "../../src/gateway/browser-auth.ts";

const ISSUER = "https://control-plane.example.test";
const OTHER_ISSUER = "https://legacy-control-plane.example.test";
const GATEWAY = "gateway-b";
const TENANT = "tenant-b";

const ed = generateKeyPairSync("ed25519");
const edOther = generateKeyPairSync("ed25519");
const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

const edSpki = ed.publicKey.export({ type: "spki", format: "pem" }).toString();
const p256Spki = p256.publicKey.export({ type: "spki", format: "pem" }).toString();

const nowS = (): number => Math.floor(Date.now() / 1000);

function baseClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = nowS();
  return {
    iss: ISSUER,
    aud: GATEWAY,
    sub: "user-alice",
    tid: TENANT,
    iat: now,
    exp: now + 300,
    jti: "jti-1",
    ...over,
  };
}

async function sign(
  payload: Record<string, unknown> = baseClaims(),
  options: { key?: KeyObject; alg?: JWSAlgorithm } = {},
): Promise<string> {
  return new SignJWT(payload as JWTPayload)
    .setProtectedHeader({ alg: options.alg ?? "EdDSA", typ: "JWT" })
    .sign(options.key ?? ed.privateKey);
}

function authenticator(overrides: Partial<BrowserAuthOptions> = {}) {
  return createBrowserAuthenticator({
    issuer: ISSUER,
    identityId: GATEWAY,
    publicKey: edSpki,
    tenant: TENANT,
    ...overrides,
  });
}

function failure(result: BrowserAuthResult, status: 401 | 403, reason?: string) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected verification to fail");
  expect(result.status).toBe(status);
  if (reason !== undefined) expect(result.reason).toBe(reason);
  return result;
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

describe("gateway browser auth", () => {
  it("accepts a valid EdDSA token and keeps only the needed claims", async () => {
    const auth = authenticator();
    const token = await sign();
    const result = await auth.verify(token);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a verified token");
    expect(result.claims).toEqual({
      sub: "user-alice",
      tid: TENANT,
      identityId: GATEWAY,
      iss: ISSUER,
      exp: expect.any(Number),
      iat: expect.any(Number),
      jti: "jti-1",
    });
    expect(result.claims.nbf).toBeUndefined();
    expect(JSON.stringify(result.claims)).not.toContain(token);
  });

  it("accepts an aud array containing this gateway and any configured issuer", async () => {
    const auth = authenticator({ issuer: [ISSUER, OTHER_ISSUER] });
    const token = await sign(baseClaims({ aud: ["someone-else", GATEWAY], iss: OTHER_ISSUER }));
    const result = await auth.verify(token);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.claims.identityId).toBe(GATEWAY);
  });

  it("accepts PEM, KeyObject and public JWK configuration", async () => {
    const token = await sign();
    expect((await authenticator({ publicKey: ed.publicKey }).verify(token)).ok).toBe(true);
    expect((await authenticator({ publicKey: await exportJWK(ed.publicKey) }).verify(token)).ok).toBe(true);
  });

  it("answers 401 for a missing, empty, malformed or non-JWT credential", async () => {
    const auth = authenticator();
    failure(await auth.authenticate({}), 401, AUTH_REASON.missingToken);
    failure(await auth.verify(""), 401, AUTH_REASON.missingToken);
    failure(await auth.verify("not-a-jwt"), 401);
    failure(await auth.verify("only.two"), 401);
    failure(await auth.verify("!!!.@@@.###"), 401);
    failure(await auth.verify("e30.e30.e30"), 401);
    failure(await auth.verify(" bearer abc"), 401);
  });

  it("rejects an expired token, a future nbf and a missing exp", async () => {
    const auth = authenticator();
    const now = nowS();
    failure(await auth.verify(await sign(baseClaims({ exp: now - 60 }))), 401, AUTH_REASON.tokenExpired);
    failure(await auth.verify(await sign(baseClaims({ nbf: now + 120 }))), 401, AUTH_REASON.tokenNotYetValid);
    const withoutExp = baseClaims();
    delete withoutExp.exp;
    failure(await auth.verify(await sign(withoutExp)), 401, AUTH_REASON.claimsInvalid);
  });

  it("honours clockTolerance and maxTokenAge", async () => {
    const now = nowS();
    const recentlyExpired = await sign(baseClaims({ exp: now - 10 }));
    failure(await authenticator().verify(recentlyExpired), 401, AUTH_REASON.tokenExpired);
    expect((await authenticator({ clockTolerance: 60 }).verify(recentlyExpired)).ok).toBe(true);

    const stale = await sign(baseClaims({ iat: now - 600 }));
    failure(await authenticator({ maxTokenAge: 60 }).verify(stale), 401, AUTH_REASON.tokenTooOld);
    expect((await authenticator({ maxTokenAge: 3600 }).verify(stale)).ok).toBe(true);
  });

  it("rejects a wrong audience and a missing or invalid subject or tenant", async () => {
    const auth = authenticator();
    failure(await auth.verify(await sign(baseClaims({ aud: "gateway-a" }))), 401, AUTH_REASON.audienceInvalid);
    failure(await auth.verify(await sign(baseClaims({ aud: ["gateway-a", "gateway-c"] }))), 401, AUTH_REASON.audienceInvalid);
    failure(await auth.verify(await sign(baseClaims({ aud: [GATEWAY, 42] }))), 401, AUTH_REASON.audienceInvalid);

    const missingSub = baseClaims();
    delete missingSub.sub;
    failure(await auth.verify(await sign(missingSub)), 401, AUTH_REASON.subjectInvalid);
    failure(await auth.verify(await sign(baseClaims({ sub: "" }))), 401, AUTH_REASON.subjectInvalid);
    failure(await auth.verify(await sign(baseClaims({ sub: "   " }))), 401, AUTH_REASON.subjectInvalid);
    failure(await auth.verify(await sign(baseClaims({ sub: "s".repeat(MAX_SUBJECT_CHARS + 1) }))), 401, AUTH_REASON.subjectInvalid);

    const missingTid = baseClaims();
    delete missingTid.tid;
    failure(await auth.verify(await sign(missingTid)), 401, AUTH_REASON.tenantInvalid);
    failure(await auth.verify(await sign(baseClaims({ tid: "" }))), 401, AUTH_REASON.tenantInvalid);
    failure(await auth.verify(await sign(baseClaims({ tid: "t".repeat(MAX_TENANT_CHARS + 1) }))), 401, AUTH_REASON.tenantInvalid);
  });

  it("rejects a forged signature, a tampered payload and algorithm confusion", async () => {
    const auth = authenticator();
    failure(await auth.verify(await sign(baseClaims(), { key: edOther.privateKey })), 401, AUTH_REASON.signatureInvalid);

    const genuine = await sign();
    const [header, payload, signature] = genuine.split(".");
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.sub = "user-mallory";
    const tampered = `${header}.${Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url")}.${signature}`;
    failure(await auth.verify(tampered), 401, AUTH_REASON.signatureInvalid);

    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(baseClaims())}.`;
    failure(await auth.verify(none), 401, AUTH_REASON.algorithmNotAllowed);

    const hsHeader = b64({ alg: "HS256", typ: "JWT" });
    const hsPayload = b64(baseClaims());
    const hsSignature = createHmac("sha256", edSpki).update(`${hsHeader}.${hsPayload}`).digest("base64url");
    failure(await auth.verify(`${hsHeader}.${hsPayload}.${hsSignature}`), 401, AUTH_REASON.algorithmNotAllowed);
  });

  it("enforces the configured algorithm whitelist and refuses none and HMAC algorithms at creation", async () => {
    const esToken = await sign(baseClaims(), { key: p256.privateKey, alg: "ES256" });
    const edToken = await sign();

    expect((await authenticator({ publicKey: p256Spki, algorithms: ["ES256"] }).verify(esToken)).ok).toBe(true);
    failure(await authenticator({ publicKey: p256Spki, algorithms: ["ES256"] }).verify(edToken), 401, AUTH_REASON.algorithmNotAllowed);
    failure(await authenticator({ algorithms: ["EdDSA"] }).verify(esToken), 401, AUTH_REASON.algorithmNotAllowed);
    expect(DEFAULT_BROWSER_AUTH_ALGORITHMS).toEqual(["EdDSA", "ES256"]);

    expect(() => authenticator({ algorithms: ["none" as never] })).toThrow();
    expect(() => authenticator({ algorithms: ["HS256" as never] })).toThrow();
    expect(() => authenticator({ publicKey: { kty: "oct", k: "c2VjcmV0" } })).toThrow();
    expect(() => authenticator({ publicKey: ed.privateKey })).toThrow();
    expect(() => authenticator({ issuer: [] })).toThrow();
    expect(() => authenticator({ issuer: "   " })).toThrow();
    expect(() => authenticator({ cookieName: "bad name" })).toThrow();
  });

  it("refuses identity A's token at gateway B with 403, and the external response matches a 401", async () => {
    const auth = authenticator();
    const tokenA = await sign(baseClaims({ aud: "gateway-a", tid: "tenant-a", sub: "user-a" }));
    const crossIdentity = failure(await auth.verify(tokenA), 403, AUTH_REASON.tenantMismatch);

    const tokenATenant = await sign(baseClaims({ aud: GATEWAY, tid: "tenant-a" }));
    failure(await auth.verify(tokenATenant), 403, AUTH_REASON.tenantMismatch);

    const wrongAudience = failure(
      await auth.verify(await sign(baseClaims({ aud: "gateway-a", tid: TENANT }))),
      401,
      AUTH_REASON.audienceInvalid,
    );

    const missing = failure(await auth.authenticate({}), 401, AUTH_REASON.missingToken);
    const expired = failure(await auth.verify(await sign(baseClaims({ exp: nowS() - 60 }))), 401, AUTH_REASON.tokenExpired);

    for (const failed of [crossIdentity, wrongAudience, missing, expired]) {
      expect(toAuthFailureResponse(failed).body).toBe(unauthorizedBody());
    }
    const response403 = toAuthFailureResponse(crossIdentity);
    expect(response403.status).toBe(403);
    expect(response403.headers).not.toHaveProperty("www-authenticate");
    const response401 = toAuthFailureResponse(missing);
    expect(response401.status).toBe(401);
    expect(response401.headers["www-authenticate"]).toBe(AUTH_CHALLENGE);
  });

  it("never trusts X-Forwarded-User, X-User or X-Auth-Request-* headers", async () => {
    const auth = authenticator();
    const forged: Record<string, string> = {
      "x-forwarded-user": "alice",
      "x-user": "alice",
      "x-auth-request-user": "alice",
      "x-auth-request-email": "alice@example.test",
      "x-remote-user": "alice",
      "x-forwarded-email": "alice@example.test",
      host: "gateway-b.internal",
    };
    expect(readBrowserCredential(forged)).toBeNull();
    failure(await auth.authenticate(forged), 401, AUTH_REASON.missingToken);

    const token = await sign(baseClaims({ sub: "user-from-token" }));
    const result = await auth.authenticate({ ...forged, authorization: `Bearer ${token}` });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.claims.sub).toBe("user-from-token");
  });

  it("keeps the token, the key and the internal reason out of the failure response", async () => {
    const auth = authenticator();
    const expired = await sign(baseClaims({ exp: nowS() - 60 }));
    const forged = await sign(baseClaims(), { key: edOther.privateKey });
    const crossTenant = await sign(baseClaims({ tid: "tenant-a" }));

    const cases: ReadonlyArray<readonly [string, 401 | 403]> = [
      [expired, 401],
      [forged, 401],
      [crossTenant, 403],
    ];
    for (const [credential, status] of cases) {
      const result = await auth.verify(credential);
      failure(result, status);
      if (result.ok) throw new Error("expected failure");
      const response = toAuthFailureResponse(result);
      const serialized = JSON.stringify(response);
      expect(response.body).toBe(unauthorizedBody());
      expect(serialized).not.toContain(credential);
      expect(serialized).not.toContain(credential.split(".")[1]);
      expect(serialized).not.toContain(edSpki.split("\n")[1]);
      expect(serialized).not.toContain(result.reason);
      for (const word of ["identity", "expired", "tenant", "signature", "subject", "invalid_token"]) {
        expect(serialized.toLowerCase()).not.toContain(word);
      }
      expect(JSON.stringify(result)).not.toContain(credential);
    }
  });
});

describe("browser credential reading", () => {
  it("reads only Authorization: Bearer", () => {
    expect(readBrowserCredential({ authorization: "Bearer abc.def.ghi" })).toBe("abc.def.ghi");
    expect(readBrowserCredential({ Authorization: "bearer abc" })).toBe("abc");
    expect(readBrowserCredential({ authorization: "Bearer    abc   " })).toBe("abc");
    expect(readBrowserCredential({ authorization: ["Bearer abc"] })).toBe("abc");
    expect(readBrowserCredential({ authorization: "Basic abc" })).toBeNull();
    expect(readBrowserCredential({ authorization: "Bearer" })).toBeNull();
    expect(readBrowserCredential({ authorization: "Bearer " })).toBeNull();
    expect(readBrowserCredential({ authorization: "Bearer a b" })).toBeNull();
    expect(readBrowserCredential({ authorization: ["Bearer a", "Bearer b"] })).toBeNull();
    expect(readBrowserCredential({})).toBeNull();
    expect(readBrowserCredential({ authorization: "Basic abc", cookie: "omb_gw=tok" }, { cookieName: "omb_gw" })).toBeNull();
    expect(readBrowserCredential({ authorization: ["Bearer a", "Bearer b"], cookie: "omb_gw=tok" }, { cookieName: "omb_gw" })).toBeNull();
  });

  it("reads the configured cookie only when one is configured", async () => {
    const token = await sign();
    const headers = { cookie: `theme=dark; omb_gw=${token}; other=1` };
    expect(readBrowserCredential(headers)).toBeNull();
    expect(readBrowserCredential(headers, { cookieName: "omb_gw" })).toBe(token);
    expect(readBrowserCredential({ cookie: 'omb_gw="quoted"' }, { cookieName: "omb_gw" })).toBe("quoted");

    failure(await authenticator().authenticate(headers), 401, AUTH_REASON.missingToken);
    const withCookie = await authenticator({ cookieName: "omb_gw" }).authenticate(headers);
    expect(withCookie.ok).toBe(true);

    const viaBearer = await authenticator({ cookieName: "omb_gw" }).authenticate({
      ...headers,
      authorization: `Bearer ${token}`,
    });
    expect(viaBearer.ok).toBe(true);
  });
});