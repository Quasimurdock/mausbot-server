import { generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { b64u } from "../../src/e2e/credentials.ts";
import { CONFIG_ERROR, ConfigError, configFromEnv, DEFAULT_APP, parseConfig, summarize } from "../../src/gateway/config.ts";

/** The 65-byte uncompressed point the host publishes, taken from the tail of a real SPKI encoding. */
function transportPublicKey(): Uint8Array {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return new Uint8Array(spki.subarray(spki.length - 65));
}

const pskText = (): string => b64u(randomBytes(32));

const signing = generateKeyPairSync("ed25519");
const publicPem = signing.publicKey.export({ type: "spki", format: "pem" }).toString();
const privatePem = signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const bundle = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  identityId: "alice",
  deviceId: "dev_alice",
  hostUrl: "ws://127.0.0.1:8810/v1/e2e",
  remoteStatic: b64u(transportPublicKey()),
  psk: pskText(),
  app: "web-gateway/0.1.0",
  ...over,
});

const failure = (run: () => unknown): ConfigError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected a ConfigError");
};

describe("gateway config", () => {
  it("accepts an enrollment bundle and exposes no secret in its enumerable shape", () => {
    const raw = bundle();
    const config = parseConfig(raw);
    expect(config.identityId).toBe("alice");
    expect(config.deviceId).toBe("dev_alice");
    expect(config.hostUrl).toBe("ws://127.0.0.1:8810/v1/e2e");
    expect(config.app).toBe("web-gateway/0.1.0");
    expect(config.edge).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(config.health).toEqual({ host: "127.0.0.1", port: 8090 });
    expect(config.carrier).toBe(false);
    expect(config.secrets.psk).toHaveLength(32);
    expect(config.secrets.remoteStatic[0]).toBe(0x04);
    // The bundle's own psk text must not survive a spread or a stringify.
    const text = JSON.stringify(config) + JSON.stringify({ ...config });
    expect(text).not.toContain(String(raw.psk));
    expect(text).not.toContain(String(raw.remoteStatic));
    expect(Object.keys(config)).not.toContain("secrets");
  });

  it("defaults app to the gateway's own version", () => {
    expect(parseConfig(bundle({ app: undefined })).app).toBe(DEFAULT_APP);
  });

  it("names the bad field and never echoes its value", () => {
    const secret = pskText();
    const error = failure(() => parseConfig(bundle({ psk: `${secret}x` })));
    expect(error.code).toBe(CONFIG_ERROR.field);
    expect(error.field).toBe("psk");
    expect(error.message).not.toContain(secret);
  });

  it("rejects a missing or short psk, and a non-canonical base64url", () => {
    expect(failure(() => parseConfig(bundle({ psk: undefined }))).field).toBe("psk");
    expect(failure(() => parseConfig(bundle({ psk: b64u(randomBytes(31)) }))).field).toBe("psk");
    // Padding is not part of the strict alphabet.
    expect(failure(() => parseConfig(bundle({ psk: `${b64u(randomBytes(24))}======` }))).field).toBe("psk");
  });

  it("rejects a transport key that is not an uncompressed P-256 point", () => {
    const compressed = transportPublicKey();
    compressed[0] = 0x02;
    expect(failure(() => parseConfig(bundle({ remoteStatic: b64u(compressed) }))).field).toBe("remoteStatic");
    expect(failure(() => parseConfig(bundle({ remoteStatic: b64u(compressed.subarray(0, 33)) }))).field).toBe("remoteStatic");
  });

  it("rejects an app that is too long or carries control characters", () => {
    expect(failure(() => parseConfig(bundle({ app: `web-gateway/${"1".repeat(40)}` }))).field).toBe("app");
    expect(failure(() => parseConfig(bundle({ app: "web-gateway/0.1.0\u0000" }))).field).toBe("app");
    expect(failure(() => parseConfig(bundle({ app: "<script>" }))).field).toBe("app");
  });

  it("rejects a host URL that is not a direct WebSocket endpoint", () => {
    expect(failure(() => parseConfig(bundle({ hostUrl: "http://127.0.0.1:8810/v1/e2e" }))).field).toBe("hostUrl");
    expect(failure(() => parseConfig(bundle({ hostUrl: "ws://127.0.0.1:8810/" }))).field).toBe("hostUrl");
    expect(failure(() => parseConfig(bundle({ hostUrl: "ws://user:pw@127.0.0.1:8810/v1/e2e" }))).field).toBe("hostUrl");
  });

  it("rejects a bundle from another protocol version", () => {
    const error = failure(() => parseConfig(bundle({ v: 2 })));
    expect(error.field).toBe("v");
    expect(error.code).toBe(CONFIG_ERROR.field);
  });

  it("reads the file before the inline JSON, and both before single variables", () => {
    const file = bundle({ identityId: "from_file" });
    const inline = bundle({ identityId: "from_inline" });
    expect(parseConfig(configFromEnv({ OMB_GATEWAY_CONFIG_FILE: "/x.json", OMB_GATEWAY_CONFIG: JSON.stringify(inline) }, () => JSON.stringify(file))).identityId).toBe("from_file");
    expect(parseConfig(configFromEnv({ OMB_GATEWAY_CONFIG: JSON.stringify(inline) }, () => "")).identityId).toBe("from_inline");
    const single = bundle({ identityId: "from_vars" });
    const env = {
      OMB_GATEWAY_IDENTITY_ID: String(single.identityId),
      OMB_GATEWAY_DEVICE_ID: String(single.deviceId),
      OMB_GATEWAY_HOST_URL: String(single.hostUrl),
      OMB_GATEWAY_REMOTE_STATIC: String(single.remoteStatic),
      OMB_GATEWAY_PSK: String(single.psk),
      OMB_GATEWAY_EDGE_PORT: "9000",
      OMB_GATEWAY_CARRIER: "1",
    };
    const config = parseConfig(configFromEnv(env, () => ""));
    expect(config.identityId).toBe("from_vars");
    expect(config.edge.port).toBe(9000);
    expect(config.carrier).toBe(true);
  });

  it("reports an unreadable file and an empty environment with the source code", () => {
    const unreadable = failure(() =>
      configFromEnv({ OMB_GATEWAY_CONFIG_FILE: "/nope.json" }, () => {
        throw new Error("ENOENT");
      }),
    );
    expect(unreadable.code).toBe(CONFIG_ERROR.source);
    expect(failure(() => configFromEnv({}, () => "")).code).toBe(CONFIG_ERROR.source);
  });

  it("rejects a carrier flag that is not 0 or 1", () => {
    const error = failure(() =>
      configFromEnv({ OMB_GATEWAY_IDENTITY_ID: "alice", OMB_GATEWAY_CARRIER: "2" }, () => ""),
    );
    expect(error.field).toBe("OMB_GATEWAY_CARRIER");
  });

  it("summarizes without the key itself", () => {
    const config = parseConfig(bundle());
    const summary = summarize(config);
    expect(summary.host).toBe("ws://127.0.0.1:8810/v1/e2e");
    expect(summary.hostKeyId).toHaveLength(22);
    expect(JSON.stringify(summary)).not.toContain(b64u(config.secrets.remoteStatic));
  });

  it("keeps browser auth optional and defaults the cookie name", () => {
    expect(parseConfig(bundle()).auth).toBeUndefined();
    const minimal = parseConfig(bundle({ auth: { issuer: "https://control-plane.example.test", publicKey: publicPem } }));
    expect(minimal.auth).toEqual({
      issuer: "https://control-plane.example.test",
      publicKey: publicPem,
      cookieName: "omb_gw",
    });
    const full = parseConfig(
      bundle({
        auth: {
          issuer: ["https://a.example.test", "https://b.example.test"],
          publicKey: publicPem,
          tenant: "tenant-a",
          cookieName: "gw_session",
          clockTolerance: 30,
          maxTokenAge: 3600,
          algorithms: ["EdDSA", "ES256"],
        },
      }),
    );
    expect(full.auth).toEqual({
      issuer: ["https://a.example.test", "https://b.example.test"],
      publicKey: publicPem,
      tenant: "tenant-a",
      cookieName: "gw_session",
      clockTolerance: 30,
      maxTokenAge: 3600,
      algorithms: ["EdDSA", "ES256"],
    });
  });

  it("rejects a malformed auth block by field without echoing values", () => {
    const badKey = "not-a-key-7f3c19";
    const keyError = failure(() => parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: badKey } })));
    expect(keyError.field).toBe("auth.publicKey");
    expect(keyError.message).not.toContain(badKey);
    const privateKeyError = failure(() => parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: privatePem } })));
    expect(privateKeyError.field).toBe("auth.publicKey");
    expect(privateKeyError.message).not.toContain("PRIVATE KEY");

    const issuerValue = "bad\u0000issuer";
    const issuerError = failure(() => parseConfig(bundle({ auth: { issuer: issuerValue, publicKey: publicPem } })));
    expect(issuerError.field).toBe("auth.issuer");
    expect(issuerError.message).not.toContain(issuerValue);
    expect(failure(() => parseConfig(bundle({ auth: { issuer: [], publicKey: publicPem } }))).field).toBe("auth.issuer");

    const cookieValue = "bad cookie";
    const cookieError = failure(() =>
      parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: publicPem, cookieName: cookieValue } })),
    );
    expect(cookieError.field).toBe("auth.cookieName");
    expect(cookieError.message).not.toContain(cookieValue);

    expect(
      failure(() => parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: publicPem, algorithms: ["HS256"] } })))
        .field,
    ).toBe("auth.algorithms");
    expect(
      failure(() => parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: publicPem, clockTolerance: -1 } })))
        .field,
    ).toBe("auth.clockTolerance");
    expect(
      failure(() => parseConfig(bundle({ auth: { issuer: "https://issuer.example.test", publicKey: publicPem, maxTokenAge: 0 } })))
        .field,
    ).toBe("auth.maxTokenAge");
    expect(failure(() => parseConfig(bundle({ auth: "yes" }))).field).toBe("auth");
  });

  it("reads browser auth from environment variables", () => {
    const env = {
      OMB_GATEWAY_IDENTITY_ID: "alice",
      OMB_GATEWAY_DEVICE_ID: "dev_alice",
      OMB_GATEWAY_HOST_URL: "ws://127.0.0.1:8810/v1/e2e",
      OMB_GATEWAY_REMOTE_STATIC: b64u(transportPublicKey()),
      OMB_GATEWAY_PSK: pskText(),
      OMB_GATEWAY_AUTH_ISSUER: "https://issuer.example.test",
      OMB_GATEWAY_AUTH_PUBLIC_KEY: publicPem,
      OMB_GATEWAY_AUTH_TENANT: "tenant-a",
      OMB_GATEWAY_AUTH_COOKIE_NAME: "gw_cookie",
      OMB_GATEWAY_AUTH_CLOCK_TOLERANCE: "15",
      OMB_GATEWAY_AUTH_MAX_TOKEN_AGE: "1200",
      OMB_GATEWAY_AUTH_ALGORITHMS: "EdDSA, ES256",
    };
    const config = parseConfig(configFromEnv(env, () => ""));
    expect(config.auth).toEqual({
      issuer: "https://issuer.example.test",
      publicKey: publicPem,
      tenant: "tenant-a",
      cookieName: "gw_cookie",
      clockTolerance: 15,
      maxTokenAge: 1200,
      algorithms: ["EdDSA", "ES256"],
    });
  });
});

describe("gateway config file reader", () => {
  it("keeps a ConfigError raised by the file reader instead of masking it as unreadable", () => {
    const error = failure(() =>
      configFromEnv({ OMB_GATEWAY_CONFIG_FILE: "/x.json" }, () => {
        throw new ConfigError(CONFIG_ERROR.permissions, "OMB_GATEWAY_CONFIG_FILE", "is accessible by other users");
      }),
    );
    expect(error.code).toBe(CONFIG_ERROR.permissions);
    expect(error.field).toBe("OMB_GATEWAY_CONFIG_FILE");
  });
});
