/**
 * Reconnection policy: classification of the disconnect reason and exponential backoff with jitter.
 */
import { DisconnectReason } from "baileys";

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 60_000;
/** Short fixed delay for `restartRequired` (515): the server asks to reopen right after pairing. */
export const RESTART_DELAY_MS = 500;
/** A connection only "resets" the backoff after staying open for this long (avoids an open->close storm). */
export const STABLE_CONNECTION_MS = 30_000;
/** `badSession` (500): attempts before giving up without deleting the session. */
export const MAX_BAD_SESSION_RETRIES = 3;

export interface BackoffOptions {
  baseMs?: number;
  capMs?: number;
  /** Source of randomness in [0,1); injectable for tests. */
  random?: () => number;
}

/**
 * Exponential backoff with "equal jitter": delay in [exp/2, exp], with `exp = min(cap, base * 2^attempt)`.
 * `attempt` starts at 0. Never exceeds `capMs`.
 */
export function computeBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? BACKOFF_BASE_MS;
  const cap = options.capMs ?? BACKOFF_CAP_MS;
  const random = options.random ?? Math.random;
  const exp = Math.min(cap, base * 2 ** Math.min(Math.max(attempt, 0), 30));
  return Math.min(cap, Math.round(exp / 2 + random() * (exp / 2)));
}

export type DisconnectDecision =
  /** Session revoked by WhatsApp. Do not reconnect, do not delete anything. */
  | { action: "logged_out" }
  /** Reopen right away, without counting as a failure (server request). */
  | { action: "restart"; reason: string }
  /** Transient failure: reopen with backoff. */
  | { action: "backoff"; reason: string; countsAsBadSession?: boolean }
  /** Stop without reconnecting and without deleting the session; needs an explicit action (start/login). */
  | { action: "stop"; reason: string };

export interface DisconnectContext {
  /** `creds.registered`: is the account already paired in this auth dir? */
  registered: boolean;
  /** Was the state before the drop `awaiting_login` (QR/pairing pending)? */
  awaitingLogin: boolean;
  /** How many times in a row badSession came. */
  badSessionRetries: number;
}

/**
 * Decides what to do after `connection: "close"`, from the Boom `statusCode`.
 *
 * Decisions (all of them keep the session on disk):
 *  - 401 loggedOut: session revoked -> `logged_out`, no reconnection. Only a new login fixes it.
 *  - 515 restartRequired: expected after pairing; reopens right away.
 *  - 440 connectionReplaced: another instance took over the same session. Reconnecting would make the two fight
 *    in a loop (and risks the number), so we stop (`stop`) and leave it to the account owner to decide.
 *  - 500 badSession: may be transient; retries a few times with backoff and then stops. We do NOT delete the
 *    session (Baileys/examples usually do; here only `logout()` deletes).
 *  - 411 multideviceMismatch: incompatible version/account; reconnecting does not help -> `stop`.
 *  - 403 forbidden: restricted/banned account -> `stop` (insisting makes it worse).
 *  - 408 with login pending and an unpaired account: QR expired -> `stop` (do not retry forever with nobody
 *    scanning; `start()`/login generates a new QR).
 *  - others (428, 408, 503, no code): transient -> backoff.
 */
export function classifyDisconnect(
  statusCode: number | undefined,
  context: DisconnectContext,
): DisconnectDecision {
  switch (statusCode) {
    case DisconnectReason.loggedOut:
      return { action: "logged_out" };
    case DisconnectReason.restartRequired:
      return { action: "restart", reason: "restart_required" };
    case DisconnectReason.connectionReplaced:
      return { action: "stop", reason: "connection_replaced" };
    case DisconnectReason.badSession:
      if (context.badSessionRetries >= MAX_BAD_SESSION_RETRIES) {
        return { action: "stop", reason: "bad_session" };
      }
      return { action: "backoff", reason: "bad_session", countsAsBadSession: true };
    case DisconnectReason.multideviceMismatch:
      return { action: "stop", reason: "multidevice_mismatch" };
    case DisconnectReason.forbidden:
      return { action: "stop", reason: "forbidden" };
    case DisconnectReason.timedOut:
      if (!context.registered && context.awaitingLogin) return { action: "stop", reason: "qr_expired" };
      return { action: "backoff", reason: "timed_out" };
    case DisconnectReason.connectionClosed:
      return { action: "backoff", reason: "connection_closed" };
    case DisconnectReason.unavailableService:
      return { action: "backoff", reason: "unavailable_service" };
    default:
      return { action: "backoff", reason: statusCode === undefined ? "unknown" : `status_${statusCode}` };
  }
}

/** Schedules at most ONE reconnection at a time. `cancel()` disarms it. */
export class ReconnectScheduler {
  private timer: NodeJS.Timeout | null = null;

  get pending(): boolean {
    return this.timer !== null;
  }

  /** Returns false (and ignores) if a timer is already pending: avoids a reconnection storm. */
  schedule(delayMs: number, task: () => void): boolean {
    if (this.timer) return false;
    this.timer = setTimeout(() => {
      this.timer = null;
      task();
    }, delayMs);
    this.timer.unref?.();
    return true;
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
