// One web identity's phone, as a state machine: dial, stay open, back off, or stop for good.
// The e2e session itself is not touched: this reuses `dial()` from ../e2e/phone.ts and the close codes from the spec,
// and only the browser tunnel (P2) sees the session underneath.
import { CLOSE } from "../e2e/noise.ts";
import { initialStatus, type CarrierPhase, type GatewayStatus, type PhoneState } from "./status.ts";

/** The part of `E2ESession` the state machine uses. Kept structural so tests drive it without a network. */
export interface PhoneSession {
  readonly closed: Promise<number>;
  readonly removed: boolean;
  readonly activeStreams: number;
  close(code: number): void;
}

export interface DialRequest {
  /** Increments on every attempt. A dial that resolves after a newer one started must be discarded. */
  readonly generation: number;
}

export type Dial = (request: DialRequest) => Promise<PhoneSession>;

/** Injected so tests control time; production passes the globals. */
export interface GatewayTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export const systemTimers: GatewayTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface BackoffPolicy {
  /** The first wait after a failed attempt. */
  readonly baseMs: number;
  readonly maxMs: number;
  /** Fraction of the delay added or removed at random, so many gateways restarting together do not sync up. */
  readonly spread: number;
  /** How long a session must stay open before the attempt counter resets. */
  readonly stableMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 1_000, maxMs: 60_000, spread: 0.2, stableMs: 30_000 };

/** 1s, 2s, 4s … capped, ±20%. */
export function backoffDelay(attempt: number, policy: BackoffPolicy, random: () => number): number {
  const exponent = Math.max(0, Math.min(30, attempt - 1));
  const base = Math.min(policy.maxMs, policy.baseMs * 2 ** exponent);
  const spread = Math.max(0, Math.min(1, policy.spread));
  const factor = 1 + (random() * 2 - 1) * spread;
  return Math.max(0, Math.round(base * factor));
}

export interface RuntimeOptions {
  readonly dial: Dial;
  readonly timers?: GatewayTimers;
  readonly random?: () => number;
  readonly backoff?: Partial<BackoffPolicy>;
  readonly onStatus?: (status: GatewayStatus) => void;
  /** Runs once a session is open; the returned attachment is released when that session ends or is replaced. */
  readonly attach?: SessionAttach;
  /** GW-502: optional carrier upgrade for each opened session; a phase is applied only while that session is current. */
  readonly carrier?: CarrierStart;
}

/** Whatever was bound to one session (the loopback bridge), released when the session stops being current. */
export interface SessionAttachment {
  close(): void | Promise<void>;
}

export type SessionAttach = (session: PhoneSession) => SessionAttachment | void;

/** GW-502: begins the optional carrier upgrade on a session that just opened. */
export type CarrierStart = (session: PhoneSession, report: (phase: CarrierPhase) => void) => void;

const failureCode = (error: unknown): number | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
};

const failureName = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && name.length > 0 && name.length <= 40 ? name : "dial_failed";
};

export class GatewayRuntime {
  readonly #dial: Dial;
  readonly #timers: GatewayTimers;
  readonly #random: () => number;
  readonly #backoff: BackoffPolicy;
  readonly #onStatus: ((status: GatewayStatus) => void) | null;
  readonly #attach: SessionAttach | null;
  readonly #carrierStart: CarrierStart | null;
  #status: GatewayStatus;
  #session: PhoneSession | null = null;
  #attachment: SessionAttachment | null = null;
  /** Bumped by every attempt and by stop(): any callback from an older generation returns without acting. */
  #generation = 0;
  #stopped = false;
  #opens = 0;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #stability: ReturnType<typeof setTimeout> | null = null;
  #carrier: CarrierPhase = "ws";

  constructor(options: RuntimeOptions) {
    this.#dial = options.dial;
    this.#timers = options.timers ?? systemTimers;
    this.#random = options.random ?? Math.random;
    this.#backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.#onStatus = options.onStatus ?? null;
    this.#attach = options.attach ?? null;
    this.#carrierStart = options.carrier ?? null;
    this.#status = initialStatus(this.#timers.now());
  }

  status(): GatewayStatus {
    const base = this.#status;
    return { ...base, streams: this.#session?.activeStreams ?? 0, carrier: this.#carrier };
  }

  /** True once the host said this device is gone, or stop() was called: the gateway will not dial again. */
  get retired(): boolean {
    return this.#stopped;
  }

  start(): void {
    if (this.#stopped || this.#status.state !== "idle") return;
    this.#connect();
  }

  /** The carrier layer reports where the upgrade got to; only the label changes, never the session. */
  setCarrier(phase: CarrierPhase): void {
    if (this.#carrier === phase) return;
    this.#carrier = phase;
    this.#emit();
  }

  #carrierPhase(session: PhoneSession, phase: CarrierPhase): void {
    if (this.#session !== session) return;
    this.setCarrier(phase);
  }

  /** Stops dialing, closes the open session and any pending timer. Safe to call from a signal handler. */
  stop(code: number = CLOSE.normal): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#generation += 1;
    this.#clearRetry();
    this.#clearStability();
    const session = this.#session;
    this.#session = null;
    this.#releaseAttachment();
    try {
      session?.close(code);
    } catch {
      // A session that already ended throws from close(); nothing left to do.
    }
    this.#transition("stopped", null);
  }

  #connect(): void {
    if (this.#stopped) return;
    const generation = ++this.#generation;
    this.#transition("connecting", this.#status.lastCloseCode, { generation });
    let pending: Promise<PhoneSession>;
    try {
      pending = this.#dial({ generation });
    } catch (error) {
      // A dial that throws synchronously is a configuration fault, not a network one: treat it as a failed attempt.
      pending = Promise.reject(error);
    }
    pending.then(
      (session) => this.#opened(generation, session),
      (error: unknown) => this.#failed(generation, error),
    );
  }

  #opened(generation: number, session: PhoneSession): void {
    if (generation !== this.#generation || this.#stopped) {
      // A newer attempt took over while this handshake ran: this session must not become the active one.
      try {
        session.close(CLOSE.normal);
      } catch {
        // Already closed by the peer.
      }
      return;
    }
    this.#session = session;
    this.#opens += 1;
    this.#carrier = "ws";
    const now = this.#timers.now();
    this.#transition("open", this.#status.lastCloseCode, {
      generation,
      openedAt: now,
      reconnects: Math.max(0, this.#opens - 1),
      attempt: this.#status.attempt,
      lastFailure: null,
    });
    this.#releaseAttachment();
    if (this.#attach) {
      try {
        this.#attachment = this.#attach(session) ?? null;
      } catch {
        this.#attachment = null;
      }
    }
    this.#clearStability();
    this.#stability = this.#timers.setTimeout(() => {
      this.#stability = null;
      if (this.#session !== session || this.#stopped) return;
      if (this.#status.attempt !== 0) this.#transition("open", this.#status.lastCloseCode, { attempt: 0 });
    }, this.#backoff.stableMs);
    if (this.#carrierStart) {
      try {
        this.#carrierStart(session, (phase) => this.#carrierPhase(session, phase));
      } catch {
        // A carrier layer that fails before it starts leaves the session on the WebSocket.
      }
    }
    void session.closed.then((code) => this.#closed(session, code));
  }

  #closed(session: PhoneSession, code: number): void {
    // The session that ended must be the active one: a session replaced by a reconnect says nothing about now.
    if (this.#session !== session || this.#stopped) return;
    this.#session = null;
    this.#releaseAttachment();
    this.#clearStability();
    this.#carrier = "ws";
    if (session.removed || code === CLOSE.rejected) {
      // The host removed this device, or answered 4001 on a direct route: the bundle is dead. Do not dial again.
      this.#retire(code);
      return;
    }
    this.#retryAfter(code);
  }

  #failed(generation: number, error: unknown): void {
    if (generation !== this.#generation || this.#stopped) return;
    const code = failureCode(error);
    if (code === CLOSE.rejected) {
      this.#retire(code);
      return;
    }
    this.#retryAfter(code, failureName(error));
  }

  #retire(code: number | null): void {
    this.#stopped = true;
    this.#generation += 1;
    this.#clearRetry();
    this.#clearStability();
    this.#transition("stopped", code, { generation: this.#generation });
  }

  #retryAfter(code: number | null, failure: string | null = null): void {
    if (this.#stopped) return;
    const attempt = this.#status.attempt + 1;
    const delay = backoffDelay(attempt, this.#backoff, this.#random);
    this.#clearRetry();
    this.#transition("backoff", code, { attempt, lastFailure: failure });
    this.#retry = this.#timers.setTimeout(() => {
      this.#retry = null;
      if (this.#stopped) return;
      this.#connect();
    }, delay);
  }

  #clearRetry(): void {
    if (this.#retry === null) return;
    this.#timers.clearTimeout(this.#retry);
    this.#retry = null;
  }

  #clearStability(): void {
    if (this.#stability === null) return;
    this.#timers.clearTimeout(this.#stability);
    this.#stability = null;
  }

  #releaseAttachment(): void {
    const attachment = this.#attachment;
    this.#attachment = null;
    if (!attachment) return;
    try {
      void Promise.resolve(attachment.close()).catch(() => {});
    } catch {
      // A bridge that fails to release must not take the state machine down.
    }
  }

  #transition(
    state: PhoneState,
    lastCloseCode: number | null = this.#status.lastCloseCode,
    changes: Partial<GatewayStatus> = {},
  ): void {
    this.#status = {
      ...this.#status,
      state,
      since: this.#timers.now(),
      lastCloseCode,
      generation: this.#generation,
      ...changes,
    };
    this.#emit();
  }

  #emit(): void {
    this.#onStatus?.(this.status());
  }
}
