/**
 * Confirmation-code gate: one pending request (only one at a time, with its own validity), a lockout after
 * 5 consecutive errors and a replay table (`agent_totp_state`, counters only: never the code or the seed).
 * Rules: the code is only valid if the matched counter is STRICTLY greater than the last accepted one;
 * 5 consecutive errors lock for 15 minutes; 3 lockouts in 24 h are only released with `unlock`; during the lockout
 * the code is neither evaluated nor counted. The seed is read from the Keychain on every validation, with no cache,
 * and zeroed afterwards. Nothing here stores the code: it enters through `submit` and vanishes when the call ends.
 */
import type { SqlDatabase } from "../core/sql.js";
import type { SeedKeychain } from "./keychain.js";
import { matchTotp, normalizeCode } from "./totp.js";

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60 * 1000;
export const MAX_LOCKOUTS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Locked until `unlock` (3 lockouts in 24 h). */
export const LOCKED_UNTIL_UNLOCK = Number.MAX_SAFE_INTEGER;

export interface TotpState {
  lastCounter: number;
  failedCount: number;
  lockedUntil: number | null;
  lockouts24h: number;
  lockoutWindowStart: number | null;
  enrolledAt: number | null;
  lastOkAt: number | null;
}

export interface TotpStateStore {
  load(): TotpState;
  save(state: TotpState): void;
}

/** Single row of `agent_totp_state`. */
export class SqliteTotpStateStore implements TotpStateStore {
  constructor(private readonly db: SqlDatabase) {}

  load(): TotpState {
    const row = this.db.prepare("SELECT * FROM agent_totp_state WHERE id = 1").get() as
      | Record<string, number | null>
      | undefined;
    const num = (key: string): number | null => {
      const value = row?.[key];
      return value === undefined || value === null ? null : Number(value);
    };
    return {
      lastCounter: num("last_counter") ?? 0,
      failedCount: num("failed_count") ?? 0,
      lockedUntil: num("locked_until"),
      lockouts24h: num("lockouts_24h") ?? 0,
      lockoutWindowStart: num("lockout_window_start"),
      enrolledAt: num("enrolled_at"),
      lastOkAt: num("last_ok_at"),
    };
  }

  save(state: TotpState): void {
    this.db
      .prepare(
        `INSERT INTO agent_totp_state (id, last_counter, failed_count, locked_until, lockouts_24h,
           lockout_window_start, enrolled_at, last_ok_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_counter = excluded.last_counter,
           failed_count = excluded.failed_count, locked_until = excluded.locked_until,
           lockouts_24h = excluded.lockouts_24h, lockout_window_start = excluded.lockout_window_start,
           enrolled_at = excluded.enrolled_at, last_ok_at = excluded.last_ok_at`,
      )
      .run(
        state.lastCounter,
        state.failedCount,
        state.lockedUntil,
        state.lockouts24h,
        state.lockoutWindowStart,
        state.enrolledAt,
        state.lastOkAt,
      );
  }
}

/** Pure in-memory store, for tests and for the CLI without a database. */
export class MemoryTotpStateStore implements TotpStateStore {
  private state: TotpState = {
    lastCounter: 0,
    failedCount: 0,
    lockedUntil: null,
    lockouts24h: 0,
    lockoutWindowStart: null,
    enrolledAt: null,
    lastOkAt: null,
  };
  load(): TotpState {
    return { ...this.state };
  }
  save(state: TotpState): void {
    this.state = { ...state };
  }
}

/** Request waiting for the code. `id` is the id of the owning module's request (the approval, for example). */
export interface PendingCodeRequest {
  id: string;
  /** Epoch ms: after this the request no longer exists and a 6-digit message is ordinary conversation. */
  validUntil: number;
}

/**
 * What happens to the pending request, for a part that shows it somewhere else (the panel chat). Carries ids and
 * deadlines only, never a code.
 */
export type GateRequestEvent =
  | { phase: "opened"; id: string; validUntil: number }
  | { phase: "closed"; id: string; reason: "accepted" | "cancelled" | "expired" | "superseded" };

export type GateOutcome =
  | "accepted"
  | "wrong"
  | "replayed"
  | "locked"
  | "not_enrolled"
  | "malformed"
  | "no_request"
  | "expired"
  | "unavailable";

export interface GateResult {
  outcome: GateOutcome;
  /** Request the result refers to (the pending or the denied one), when there was one. */
  requestId: string | null;
  /** Only for `wrong` and `locked`. */
  failedCount?: number;
  attemptsLeft?: number;
  lockedUntil?: number | null;
  /** True na tentativa que acabou de travar. */
  justLocked?: boolean;
}

export interface TotpGateOptions {
  keychain: SeedKeychain;
  store: TotpStateStore;
  /** Epoch ms. */
  clock?: () => number;
  /** Error class only, never the code or the seed. */
  logger?: { warn: (obj: object, msg?: string) => void };
}

export class TotpGate {
  private pending: PendingCodeRequest | null = null;
  private readonly observers = new Set<(event: GateRequestEvent) => void>();
  private readonly keychain: SeedKeychain;
  private readonly store: TotpStateStore;
  private readonly clock: () => number;
  private readonly logger: TotpGateOptions["logger"];

  constructor(options: TotpGateOptions) {
    this.keychain = options.keychain;
    this.store = options.store;
    this.clock = options.clock ?? Date.now;
    this.logger = options.logger;
  }

  // --- pending request -------------------------------------------------------

  /** Follows the opening and closing of the pending request. Returns what removes the listener. */
  observe(listener: (event: GateRequestEvent) => void): () => void {
    this.observers.add(listener);
    return () => {
      this.observers.delete(listener);
    };
  }

  private notify(event: GateRequestEvent): void {
    for (const listener of [...this.observers]) {
      try {
        listener(event);
      } catch {
        // A listener that fails must not change what the gate decides.
      }
    }
  }

  /** Opens the request. At most one: a new one replaces the previous (returns the replaced id). */
  openRequest(request: PendingCodeRequest): { superseded: string | null } {
    const superseded = this.pending && this.pending.id !== request.id ? this.pending.id : null;
    this.pending = { ...request };
    if (superseded !== null) this.notify({ phase: "closed", id: superseded, reason: "superseded" });
    this.notify({ phase: "opened", id: request.id, validUntil: request.validUntil });
    return { superseded };
  }

  cancelRequest(id: string): boolean {
    if (this.pending?.id !== id) return false;
    this.pending = null;
    this.notify({ phase: "closed", id, reason: "cancelled" });
    return true;
  }

  /** The pending request that is valid now, or `null` (an expired request is discarded). */
  pendingRequest(now: number = this.clock()): PendingCodeRequest | null {
    if (this.pending && now >= this.pending.validUntil) {
      const expired = this.pending.id;
      this.pending = null;
      this.notify({ phase: "closed", id: expired, reason: "expired" });
    }
    return this.pending ? { ...this.pending } : null;
  }

  // --- estado ---------------------------------------------------------------

  isLocked(now: number = this.clock()): boolean {
    const until = this.store.load().lockedUntil;
    return until !== null && now < until;
  }

  status(): { enrolled: boolean; lockedUntil: number | null; failedCount: number; lastOkAt: number | null } {
    const state = this.store.load();
    const now = this.clock();
    return {
      enrolled: state.enrolledAt !== null,
      lockedUntil: state.lockedUntil !== null && now < state.lockedUntil ? state.lockedUntil : null,
      failedCount: state.failedCount,
      lastOkAt: state.lastOkAt,
    };
  }

  /** `wa totp unlock`: clears the lockout and the error counts (the replay counter stays). */
  unlock(): void {
    const state = this.store.load();
    this.store.save({
      ...state,
      lockedUntil: null,
      failedCount: 0,
      lockouts24h: 0,
      lockoutWindowStart: null,
    });
  }

  /** `wa totp reset`: forgets the enrollment (the seed was already removed from the Keychain by the caller). */
  reset(): void {
    const dropped = this.pending?.id ?? null;
    this.pending = null;
    if (dropped !== null) this.notify({ phase: "closed", id: dropped, reason: "cancelled" });
    this.store.save({
      lastCounter: 0,
      failedCount: 0,
      lockedUntil: null,
      lockouts24h: 0,
      lockoutWindowStart: null,
      enrolledAt: null,
      lastOkAt: null,
    });
  }

  /** End of setup: the seed is already in the Keychain and the confirmation code was already accepted at this counter. */
  markEnrolled(at: number, confirmedCounter: number): void {
    this.store.save({
      lastCounter: confirmedCounter,
      failedCount: 0,
      lockedUntil: null,
      lockouts24h: 0,
      lockoutWindowStart: null,
      enrolledAt: at,
      lastOkAt: null,
    });
  }

  // --- validation ------------------------------------------------------------

  /**
   * Is the code in the current window? Does not count, does not consume, ignores replay and lockout: it only
   * serves the secret screen to decide whether the message is a real code. `unavailable` = unreadable Keychain
   * (the screen fails closed).
   */
  windowMatch(code: string, now: number = this.clock()): "valid" | "invalid" | "unavailable" {
    let seed: Buffer | null;
    try {
      seed = this.keychain.read();
    } catch (error) {
      this.logUnavailable(error);
      return "unavailable";
    }
    if (!seed) return "invalid";
    try {
      return matchTotp(seed, code, now) ? "valid" : "invalid";
    } finally {
      seed.fill(0);
    }
  }

  /** Synchronous version of `submit` (the screen calls it in the same tick, before any `await`). */
  submitSync(input: { proposalId: string | null; code: string; at: number }): GateResult {
    const had = this.pending;
    const request = this.pendingRequest(input.at);
    if (!request) return { outcome: had ? "expired" : "no_request", requestId: had?.id ?? null };
    if (input.proposalId !== null && input.proposalId !== request.id) {
      return { outcome: "no_request", requestId: input.proposalId };
    }
    const result = this.verify(input.code, input.at, request.id);
    if (result.outcome === "accepted") {
      this.pending = null;
      this.notify({ phase: "closed", id: request.id, reason: "accepted" });
    }
    return result;
  }

  async submit(input: { proposalId: string | null; code: string; at: number }): Promise<GateResult> {
    return this.submitSync(input);
  }

  /** Owner CLI verification (no request), with the same lockout and replay rules. */
  async verifyCli(code: string, at: number): Promise<GateResult> {
    return this.verify(code, at, null);
  }

  private verify(code: string, at: number, requestId: string | null): GateResult {
    const state = this.store.load();
    if (state.enrolledAt === null) return { outcome: "not_enrolled", requestId };
    if (state.lockedUntil !== null && at < state.lockedUntil) {
      return { outcome: "locked", requestId, lockedUntil: state.lockedUntil, failedCount: state.failedCount };
    }
    // A trava expirou: as 5 tentativas voltam inteiras.
    const base: TotpState =
      state.lockedUntil !== null ? { ...state, lockedUntil: null, failedCount: 0 } : { ...state };
    if (normalizeCode(code) === null) return { outcome: "malformed", requestId };
    let seed: Buffer | null;
    try {
      seed = this.keychain.read();
    } catch (error) {
      this.logUnavailable(error);
      return { outcome: "unavailable", requestId };
    }
    if (!seed) return { outcome: "not_enrolled", requestId };
    let matched: { counter: number } | null;
    try {
      matched = matchTotp(seed, code, at);
    } finally {
      seed.fill(0);
    }
    if (matched === null) return this.recordWrong(base, at, requestId);
    if (matched.counter <= base.lastCounter) {
      this.store.save(base);
      return { outcome: "replayed", requestId };
    }
    this.store.save({ ...base, lastCounter: matched.counter, failedCount: 0, lastOkAt: at });
    return { outcome: "accepted", requestId };
  }

  private recordWrong(base: TotpState, at: number, requestId: string | null): GateResult {
    const failed = base.failedCount + 1;
    if (failed < MAX_FAILED_ATTEMPTS) {
      this.store.save({ ...base, failedCount: failed });
      return {
        outcome: "wrong",
        requestId,
        failedCount: failed,
        attemptsLeft: MAX_FAILED_ATTEMPTS - failed,
        lockedUntil: null,
      };
    }
    const windowOpen = base.lockoutWindowStart !== null && at - base.lockoutWindowStart < DAY_MS;
    const lockouts = (windowOpen ? base.lockouts24h : 0) + 1;
    const lockedUntil = lockouts >= MAX_LOCKOUTS_PER_DAY ? LOCKED_UNTIL_UNLOCK : at + LOCK_MS;
    this.store.save({
      ...base,
      failedCount: 0,
      lockedUntil,
      lockouts24h: lockouts,
      lockoutWindowStart: windowOpen ? base.lockoutWindowStart : at,
    });
    return {
      outcome: "wrong",
      requestId,
      failedCount: MAX_FAILED_ATTEMPTS,
      attemptsLeft: 0,
      lockedUntil,
      justLocked: true,
    };
  }

  private logUnavailable(error: unknown): void {
    // Error class only: the message of a Keychain error is never forwarded.
    this.logger?.warn(
      { errorClass: error instanceof Error ? error.name : "unknown" },
      "totp seed unavailable",
    );
  }
}
