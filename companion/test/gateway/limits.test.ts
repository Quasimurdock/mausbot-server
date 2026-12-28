// GW-702: the declared defaults, the edge request guardrails, and the spec plumbing that carries limits from the
// controller through the host agent to the provider. No VM, no msb, and timers are driven by vitest's fake clock.
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseSpecBody } from "../../src/gateway/host-agent.ts";
import {
  checkDeclaredBodySize,
  checkHeaderBudget,
  createBodyLimiter,
  createEdgeGuard,
  createGuardTimer,
  DEFAULT_EDGE_GUARD_LIMITS,
  DEFAULT_SANDBOX_LIMITS,
  edgeLimitResponse,
  EdgeLimitError,
  headerBudgetBytes,
  limitsForSpec,
  parseSandboxLimits,
  resolveEdgeGuardLimits,
  resolveSandboxLimits,
  SANDBOX_LIMIT_CEILING,
  SANDBOX_LIMIT_FIELDS,
  SandboxLimitError,
  type IdleConnection,
  type SandboxLimits,
} from "../../src/gateway/limits.ts";
import { normalizeSpec, validateSpec } from "../../src/gateway/reconcile.ts";

function capture(get: () => unknown): unknown {
  try {
    get();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("sandbox limits defaults", () => {
  it("declares a complete, frozen default set inside its own ceiling", () => {
    expect(Object.isFrozen(DEFAULT_SANDBOX_LIMITS)).toBe(true);
    expect(Object.keys(DEFAULT_SANDBOX_LIMITS).sort()).toEqual([...SANDBOX_LIMIT_FIELDS].sort());
    for (const field of SANDBOX_LIMIT_FIELDS) {
      const value = DEFAULT_SANDBOX_LIMITS[field];
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThanOrEqual(SANDBOX_LIMIT_CEILING[field]);
      expect(value).toBeLessThan(SANDBOX_LIMIT_CEILING[field]);
    }
    expect(DEFAULT_SANDBOX_LIMITS.cpus).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_SANDBOX_LIMITS.diskMb).toBeGreaterThanOrEqual(DEFAULT_SANDBOX_LIMITS.memoryMb);
    expect(DEFAULT_SANDBOX_LIMITS.maxConnections).toBeGreaterThanOrEqual(64);
    expect(DEFAULT_SANDBOX_LIMITS.bandwidthKbps).toBeGreaterThan(0);
  });

  it("merges overrides over the defaults and fills omitted fields", () => {
    const resolved = resolveSandboxLimits({ cpus: 2, memoryMb: 1024 });
    expect(resolved).toEqual({ ...DEFAULT_SANDBOX_LIMITS, cpus: 2, memoryMb: 1024 });
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(resolveSandboxLimits()).toEqual(DEFAULT_SANDBOX_LIMITS);
    expect(parseSandboxLimits({ diskMb: 4096 })).toEqual({ ...DEFAULT_SANDBOX_LIMITS, diskMb: 4096 });
  });

  it("lets declared limits win over legacy cpus/memoryMb and falls back to them per field", () => {
    const legacy = { cpus: 3, memoryMb: 768 };
    expect(limitsForSpec(legacy)).toEqual({ ...DEFAULT_SANDBOX_LIMITS, cpus: 3, memoryMb: 768 });
    expect(limitsForSpec({ ...legacy, limits: { cpus: 4 } })).toEqual({
      ...DEFAULT_SANDBOX_LIMITS,
      cpus: 4,
      memoryMb: 768,
    });
    expect(limitsForSpec()).toEqual(DEFAULT_SANDBOX_LIMITS);
  });

  it("rejects invalid and unknown limit values with a typed error that names the resource", () => {
    const cases: Array<[unknown, string | null, RegExp]> = [
      [{ cpus: 0 }, "cpus", /cpus/],
      [{ memoryMb: -1 }, "memoryMb", /memoryMb/],
      [{ diskMb: 1.5 }, "diskMb", /diskMb/],
      [{ maxConnections: 1.5 }, "maxConnections", /maxConnections/],
      [{ bandwidthKbps: Number.POSITIVE_INFINITY }, "bandwidthKbps", /bandwidthKbps/],
      [{ memoryMb: SANDBOX_LIMIT_CEILING.memoryMb + 1 }, "memoryMb", /memoryMb/],
      [{ diskMb: SANDBOX_LIMIT_CEILING.diskMb + 1 }, "diskMb", /diskMb/],
      [{ extra: 1 }, null, /unknown field: extra/],
      [{ "bad key": 1 }, null, /unknown field: bad\?key/],
      ["not-an-object", null, /must be an object/],
      [[1, 2], null, /must be an object/],
      [null, null, /must be an object/],
    ];
    for (const [input, resource, message] of cases) {
      const error = capture(() => parseSandboxLimits(input));
      expect(error).toBeInstanceOf(SandboxLimitError);
      expect(error).toMatchObject({ code: "invalid_limit", resource });
      expect((error as Error).message).toMatch(message);
    }
  });
});

describe("edge guard defaults", () => {
  it("declares a complete, frozen, positive budget and merges overrides", () => {
    expect(Object.isFrozen(DEFAULT_EDGE_GUARD_LIMITS)).toBe(true);
    for (const value of Object.values(DEFAULT_EDGE_GUARD_LIMITS)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
    // The authenticated 256 KiB upload the edge suite exercises must fit inside the default body budget.
    expect(DEFAULT_EDGE_GUARD_LIMITS.maxRequestBodyBytes).toBeGreaterThanOrEqual(256 * 1024);
    expect(resolveEdgeGuardLimits({ maxRequestBodyBytes: 1024 })).toEqual({
      ...DEFAULT_EDGE_GUARD_LIMITS,
      maxRequestBodyBytes: 1024,
    });
    expect(() => resolveEdgeGuardLimits({ maxRequestHeaderCount: 0 })).toThrow(/positive integer/);
    expect(() => resolveEdgeGuardLimits({ headerReadTimeoutMs: 1.5 })).toThrow(/positive integer/);
  });
});

describe("header budget", () => {
  const limits = resolveEdgeGuardLimits({ maxRequestHeaderCount: 3, maxRequestHeaderBytes: 64 });
  const guard = createEdgeGuard({ maxRequestHeaderCount: 3, maxRequestHeaderBytes: 64 });

  it("accepts a head at both budgets and rejects one header over the count", () => {
    const atBudget = ["host", "example.test", "accept", "*/*", "x-trace", "1"];
    expect(checkHeaderBudget(atBudget, limits)).toBeNull();
    expect(guard.checkHeaders(atBudget)).toBeNull();

    const tooMany = [...atBudget, "x-extra", "1"];
    const error = guard.checkHeaders(tooMany);
    expect(error).toBeInstanceOf(EdgeLimitError);
    expect(error).toMatchObject({ code: "too_many_headers", status: 431, limit: 3, actual: 4 });
  });

  it("rejects a head whose total name, value and framing bytes exceed the budget", () => {
    const value = "x".repeat(50);
    expect(headerBudgetBytes(["a", value])).toBe(55);
    expect(checkHeaderBudget(["a", value], limits)).toBeNull();

    const tooLarge = ["a", `${value}1234567890`];
    expect(headerBudgetBytes(tooLarge)).toBe(65);
    expect(guard.checkHeaders(tooLarge)).toMatchObject({
      code: "headers_too_large",
      status: 431,
      limit: 64,
      actual: 65,
    });
  });
});

describe("body size", () => {
  const limits = resolveEdgeGuardLimits({ maxRequestBodyBytes: 100 });
  const guard = createEdgeGuard({ maxRequestBodyBytes: 100 });

  it("rejects a declared Content-Length over the budget and leaves malformed framing to Node", () => {
    expect(checkDeclaredBodySize({ "content-length": "100" }, limits)).toBeNull();
    expect(checkDeclaredBodySize({}, limits)).toBeNull();
    expect(checkDeclaredBodySize({ "content-length": "not-a-number" }, limits)).toBeNull();
    expect(guard.checkDeclaredBody({ "content-length": "101" })).toMatchObject({
      code: "body_too_large",
      status: 413,
      limit: 100,
      actual: 101,
    });
    expect(guard.checkDeclaredBody({ "content-length": ["101", "101"] })).toMatchObject({
      code: "body_too_large",
      status: 413,
    });
    expect(guard.checkDeclaredBody({ "content-length": "9".repeat(30) })).toMatchObject({
      code: "body_too_large",
      status: 413,
    });
  });

  it("passes a streamed body within the budget through unchanged", async () => {
    const limiter = guard.bodyLimiter();
    const chunks: Buffer[] = [];
    limiter.on("data", (chunk: Buffer) => chunks.push(chunk));
    const finished = new Promise<void>((resolve, reject) => {
      limiter.on("end", resolve);
      limiter.on("error", reject);
    });
    limiter.write(Buffer.from("a".repeat(60)));
    limiter.write(Buffer.from("b".repeat(40)));
    limiter.end();
    await finished;
    expect(Buffer.concat(chunks).toString("utf8")).toBe(`${"a".repeat(60)}${"b".repeat(40)}`);
  });

  it("fails a streamed body over the budget with a typed 413 instead of crashing", async () => {
    const limiter = createBodyLimiter(100);
    const error = await new Promise<unknown>((resolve) => {
      limiter.on("error", resolve);
      limiter.resume();
      limiter.write(Buffer.alloc(80));
      limiter.write(Buffer.alloc(30));
    });
    expect(error).toBeInstanceOf(EdgeLimitError);
    expect(error).toMatchObject({ code: "body_too_large", status: 413, limit: 100, actual: 110 });
  });
});

function fakeConnection(): { connection: IdleConnection; emit: (event: string) => void; destroyed: () => number } {
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = 0;
  const connection: IdleConnection = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return connection;
    },
    once(event, listener) {
      const wrapped = (): void => {
        const list = listeners.get(event) ?? [];
        listeners.set(event, list.filter((entry) => entry !== wrapped));
        listener();
      };
      const list = listeners.get(event) ?? [];
      list.push(wrapped);
      listeners.set(event, list);
      return connection;
    },
    destroy() {
      destroyed += 1;
      return connection;
    },
  };
  return {
    connection,
    emit: (event) => {
      for (const listener of (listeners.get(event) ?? []).slice()) listener();
    },
    destroyed: () => destroyed,
  };
}

describe("edge timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires a header-read timer once at its deadline and ignores touches", () => {
    vi.useFakeTimers();
    const guard = createEdgeGuard({ headerReadTimeoutMs: 1_000 });
    const onTimeout = vi.fn();
    const timer = guard.headerTimer(onTimeout);
    vi.advanceTimersByTime(900);
    timer.touch();
    vi.advanceTimersByTime(99);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(timer.fired).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("clears a timer before its deadline", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const timer = createGuardTimer(1_000, onTimeout);
    timer.cancel();
    vi.advanceTimersByTime(5_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(timer.fired).toBe(false);
  });

  it("resets an idle timer on every touch and fires only after a silent period", () => {
    vi.useFakeTimers();
    const guard = createEdgeGuard({ idleConnectionTimeoutMs: 500 });
    const onTimeout = vi.fn();
    const timer = guard.idleTimer(onTimeout);
    vi.advanceTimersByTime(400);
    timer.touch();
    vi.advanceTimersByTime(400);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    timer.touch();
    vi.advanceTimersByTime(1_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("destroys an idle connection and keeps a busy one alive", () => {
    vi.useFakeTimers();
    const guard = createEdgeGuard({ idleConnectionTimeoutMs: 500 });
    const fake = fakeConnection();
    guard.watchConnection(fake.connection);
    vi.advanceTimersByTime(400);
    fake.emit("data");
    vi.advanceTimersByTime(400);
    expect(fake.destroyed()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(fake.destroyed()).toBe(1);
  });

  it("stops watching a connection after it closes, and maps rejections to responses", () => {
    vi.useFakeTimers();
    const guard = createEdgeGuard({ idleConnectionTimeoutMs: 500 });
    const fake = fakeConnection();
    guard.watchConnection(fake.connection);
    fake.emit("close");
    vi.advanceTimersByTime(5_000);
    expect(fake.destroyed()).toBe(0);

    const server = { headersTimeout: 0, keepAliveTimeout: 0 };
    guard.applyToServer(server);
    expect(server).toEqual({
      headersTimeout: DEFAULT_EDGE_GUARD_LIMITS.headerReadTimeoutMs,
      keepAliveTimeout: 500,
    });

    expect(edgeLimitResponse(new EdgeLimitError("body_too_large", 10, 11))).toEqual({
      status: 413,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      },
      body: JSON.stringify({ error: "body_too_large" }),
    });
    expect(edgeLimitResponse(new EdgeLimitError("too_many_headers", 1, 2)).status).toBe(431);
    expect(edgeLimitResponse(new EdgeLimitError("headers_too_large", 1, 2)).status).toBe(431);
    expect(edgeLimitResponse(new EdgeLimitError("header_timeout", 1, 2)).status).toBe(408);
    expect(edgeLimitResponse(new EdgeLimitError("idle_timeout", 1, 2)).status).toBe(408);
  });
});

describe("spec plumbing", () => {
  const base = {
    identityId: "id-alice",
    image: "omb-gateway@sha256:abc",
    egress: { host: "10.1.53.108", port: 8810 },
    edgePort: 8080,
  };

  it("carries complete limits through validateSpec and normalizeSpec", () => {
    const limits: SandboxLimits = resolveSandboxLimits({
      cpus: 2,
      memoryMb: 1024,
      diskMb: 4096,
      maxConnections: 64,
      bandwidthKbps: 5_000,
    });
    const validated = validateSpec("id-alice", { ...base, limits });
    expect(validated.limits).toEqual(limits);
    expect(validated.limits).not.toBe(limits);
    expect(normalizeSpec(validated)).toEqual(validated);
    expect(validateSpec("id-alice", base)).toEqual(base);
  });

  it("refuses an over-ceiling limit with a typed error naming the resource", () => {
    const error = capture(() =>
      validateSpec("id-alice", {
        ...base,
        limits: { ...DEFAULT_SANDBOX_LIMITS, memoryMb: SANDBOX_LIMIT_CEILING.memoryMb + 1 },
      }),
    );
    expect(error).toBeInstanceOf(SandboxLimitError);
    expect(error).toMatchObject({ code: "invalid_limit", resource: "memoryMb" });
  });

  it("host-agent accepts limits, fills defaults and rejects bad limits with a message", () => {
    const accepted = parseSpecBody({ ...base, limits: { cpus: 2 } });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.value.limits).toEqual({ ...DEFAULT_SANDBOX_LIMITS, cpus: 2 });

    const rejected = parseSpecBody({ ...base, limits: { maxConnections: 0 } });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.message).toMatch(/maxConnections/);

    const unknown = parseSpecBody({ ...base, limits: { pretend: 1 } });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.message).toMatch(/unknown field: pretend/);
  });
});