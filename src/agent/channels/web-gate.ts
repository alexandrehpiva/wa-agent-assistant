/**
 * The authenticator code asked while a panel chat turn runs. The gate itself (`TotpGate`) is the one the WhatsApp path
 * uses: one pending request, 5 wrong codes lock it, a code is valid once. This part only lets the chat see the request
 * and hand a code to that same gate; the code is checked in the same tick and forgotten. It is never logged, stored,
 * put in an error or sent to the model (the model never sees what the owner types in the code field).
 *
 * The outcome goes to the module that owns the request (a settings change, a restart, an unlock grant) exactly as a code
 * typed on WhatsApp does: the caller passes the same dispatch function to both.
 */
import { randomUUID } from "node:crypto";
import { ChatGateResult, ChatReason } from "@wa-agent/contracts";
import type { Clock } from "../../core/agent-ports.js";
import { WaError } from "../../core/types.js";

// The gate lives in `secrets`, which the agent does not import: these are the shapes it uses, and the daemon hands over
// the real gate, which has them.

/** What a code did at the gate. */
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

export interface GateAnswer {
  outcome: GateOutcome;
  requestId: string | null;
  failedCount?: number;
  attemptsLeft?: number;
  lockedUntil?: number | null;
  justLocked?: boolean;
}

/** The outcome of a code, without the code, as the module that owns the request receives it. */
export interface GateCodeOutcome extends GateAnswer {
  chatJid: string;
  messageId: string;
}

export interface PendingCodeRequest {
  id: string;
  validUntil: number;
}

/** What happens to the pending request (ids and deadlines only, never a code). */
export type GateRequestEvent =
  | { phase: "opened"; id: string; validUntil: number }
  | { phase: "closed"; id: string; reason: "accepted" | "cancelled" | "expired" | "superseded" };

/** Why a code is asked, as the card carries it (the panel words each one). */
export const WebGateReason = {
  /** A loosening of the settings. */
  SettingsChange: "settings_change",
  /** A restart of the daemon over WhatsApp. */
  DaemonRestart: "daemon_restart",
  /** An unlock the assistant asked for. */
  Grant: "grant",
} as const;

/** What the daemon hands the runtime to show code requests in the chat: the gate and how outcomes reach their owners. */
export interface WebGateHost {
  gate: WebGateSource;
  /** Wrong codes in a row that lock the gate. */
  maxAttempts: number;
  /** Hands the outcome of a code (never the code) to the module that owns the request, as for a code typed on WhatsApp. */
  dispatch: (event: GateCodeOutcome) => void;
  /** Machine reason of a request, from its id. */
  reasonOf: (requestId: string) => string;
}

/** What the chat shows about a code request, in two moments. */
export type GateCardEvent =
  | {
      phase: "requested";
      gateId: string;
      turnId: string;
      /** Machine reason; the panel words it. */
      reason: string;
      attemptsLeft: number;
      expiresAt: number;
    }
  | {
      phase: "resolved";
      gateId: string;
      turnId: string;
      state: "accepted" | "rejected" | "expired";
    };

/** The part of `TotpGate` this module uses. */
export interface WebGateSource {
  observe(listener: (event: GateRequestEvent) => void): () => void;
  pendingRequest(now?: number): PendingCodeRequest | null;
  submitSync(input: { proposalId: string | null; code: string; at: number }): GateAnswer;
  status(): { failedCount: number };
}

export interface WebGateOptions {
  gate: WebGateSource;
  /** Wrong codes in a row that lock the gate (the gate's own limit). */
  maxAttempts: number;
  clock: Clock;
  /** The turn the chat conversation is running now, or `null` (a request opened outside a chat turn is not shown). */
  runningTurn: () => string | null;
  /** Machine reason of a request, from its id (the daemon knows the prefixes of each owner module). */
  reasonOf: (requestId: string) => string;
  /** Hands the outcome (never the code) to the module that owns the request, as a WhatsApp code does. */
  dispatch: (event: GateCodeOutcome) => void;
  onEvent: (event: GateCardEvent) => void;
}

interface Tracked {
  id: string;
  turnId: string;
  validUntil: number;
  cancelTimer: () => void;
}

/** Pause between a locked gate and the next chance, as the contract wants it in `details.retryAfterSec`. */
const MIN_RETRY_SEC = 1;

/** The part of a gate host the submit needs (the options of `WebGate` and `WebGateHost` both have it). */
type CodeSubmitHost = Pick<WebGateHost, "maxAttempts" | "dispatch"> & { gate: WebGateSource };

function deniedCode(attemptsLeft: number): WaError {
  return new WaError("POLICY_DENIED", "That code was not accepted.", {
    reason: ChatReason.GateDenied,
    attemptsLeft,
  });
}

function lockedGate(lockedUntil: number | null, now: number): WaError {
  const retryAfterSec =
    lockedUntil === null ? null : Math.max(MIN_RETRY_SEC, Math.ceil((lockedUntil - now) / 1000));
  return new WaError("RATE_LIMITED", "The code gate is not taking codes now.", {
    reason: ChatReason.GateLocked,
    attemptsLeft: 0,
    retryAfterSec,
  });
}

function attemptsLeftOf(host: CodeSubmitHost): number {
  return Math.max(0, host.maxAttempts - host.gate.status().failedCount);
}

/**
 * Hands a code typed in the panel to the authenticator gate of the request `requestId` and the outcome (never the code) to
 * the module that owns it, exactly as a code typed on WhatsApp does: one pending request, the gate's own limit and lockout,
 * a code that was used is refused. A request that is not the open one is `not_found`. Throws the refusals above.
 */
export function submitCodeToGate(
  host: CodeSubmitHost,
  input: { requestId: string; code: string },
  now: number,
): { result: ChatGateResult; attemptsLeft: number } {
  if (host.gate.pendingRequest(now)?.id !== input.requestId) {
    throw new WaError("NOT_FOUND", "That code request is not open.", { reason: ChatReason.NotFound });
  }
  const result = host.gate.submitSync({ proposalId: input.requestId, code: input.code, at: now });
  // The module that owns the request answers the owner the way it does for a code typed on WhatsApp.
  const event: GateCodeOutcome = {
    requestId: result.requestId,
    outcome: result.outcome,
    chatJid: "web",
    messageId: `web-gate-${randomUUID()}`,
    ...(result.failedCount !== undefined ? { failedCount: result.failedCount } : {}),
    ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}),
    ...(result.lockedUntil !== undefined ? { lockedUntil: result.lockedUntil } : {}),
    ...(result.justLocked !== undefined ? { justLocked: result.justLocked } : {}),
  };
  queueMicrotask(() => {
    try {
      host.dispatch(event);
    } catch {
      // The outcome is already decided; a failure of the owner module is its own to report.
    }
  });
  switch (result.outcome) {
    case "accepted":
      return { result: ChatGateResult.Accepted, attemptsLeft: host.maxAttempts };
    case "wrong":
      if (result.justLocked === true) throw lockedGate(result.lockedUntil ?? null, now);
      throw deniedCode(result.attemptsLeft ?? attemptsLeftOf(host));
    case "malformed":
    case "replayed":
      throw deniedCode(attemptsLeftOf(host));
    case "locked":
      throw lockedGate(result.lockedUntil ?? null, now);
    case "not_enrolled":
    case "unavailable":
      // The gate cannot take a code at all: the chat treats it as a gate that stopped taking codes.
      throw lockedGate(null, now);
    case "expired":
    case "no_request":
      throw new WaError("NOT_FOUND", "That code request is not open.", { reason: ChatReason.NotFound });
  }
}

export class WebGate {
  private tracked: Tracked | null = null;
  private stopObserving: (() => void) | null = null;

  constructor(private readonly opts: WebGateOptions) {}

  start(): void {
    if (this.stopObserving) return;
    this.stopObserving = this.opts.gate.observe((event) => this.onGateEvent(event));
    // A request already open when the chat comes up belongs to no chat turn: nothing to show.
  }

  stop(): void {
    this.stopObserving?.();
    this.stopObserving = null;
    this.tracked?.cancelTimer();
    this.tracked = null;
  }

  /** The request the chat is showing, if it is still valid. */
  pending(): {
    gateId: string;
    turnId: string;
    reason: string;
    attemptsLeft: number;
    expiresAt: number;
  } | null {
    const tracked = this.tracked;
    if (!tracked) return null;
    const open = this.opts.gate.pendingRequest(this.opts.clock.now());
    if (open?.id !== tracked.id) return null;
    return {
      gateId: tracked.id,
      turnId: tracked.turnId,
      reason: this.opts.reasonOf(tracked.id),
      attemptsLeft: this.attemptsLeft(),
      expiresAt: tracked.validUntil,
    };
  }

  /**
   * The owner typed the code in the card. An accepted code returns `accepted`; a wrong one is a `gate_denied` error with
   * `details.attemptsLeft`; a gate that stopped taking codes is `gate_locked`; a request that is not open is `not_found`.
   */
  submitCode(input: { gateId: string; code: string }): { result: ChatGateResult; attemptsLeft: number } {
    const now = this.opts.clock.now();
    const open = this.opts.gate.pendingRequest(now);
    if (!this.tracked || this.tracked.id !== input.gateId || open?.id !== input.gateId) {
      throw new WaError("NOT_FOUND", "That code request is not open.", { reason: ChatReason.NotFound });
    }
    return submitCodeToGate(this.opts, { requestId: input.gateId, code: input.code }, now);
  }

  private attemptsLeft(): number {
    return attemptsLeftOf(this.opts);
  }

  /** A request cancelled at its own deadline (the owner module's timer fires first) is an expiry, not a refusal. */
  private endStateOf(
    reason: Extract<GateRequestEvent, { phase: "closed" }>["reason"],
    validUntil: number,
  ): "accepted" | "rejected" | "expired" {
    if (reason === "accepted") return "accepted";
    if (reason === "expired") return "expired";
    return reason === "cancelled" && this.opts.clock.now() >= validUntil ? "expired" : "rejected";
  }

  private onGateEvent(event: GateRequestEvent): void {
    if (event.phase === "opened") {
      this.tracked?.cancelTimer();
      this.tracked = null;
      const turnId = this.opts.runningTurn();
      if (turnId === null) return;
      const delay = Math.max(0, event.validUntil - this.opts.clock.now());
      const cancelTimer = this.opts.clock.setTimer(() => {
        // The gate drops an expired request when asked; that call reports the expiry through `observe`.
        this.opts.gate.pendingRequest(this.opts.clock.now());
      }, delay);
      this.tracked = { id: event.id, turnId, validUntil: event.validUntil, cancelTimer };
      this.opts.onEvent({
        phase: "requested",
        gateId: event.id,
        turnId,
        reason: this.opts.reasonOf(event.id),
        attemptsLeft: this.attemptsLeft(),
        expiresAt: event.validUntil,
      });
      return;
    }
    const tracked = this.tracked;
    if (tracked?.id !== event.id) return;
    tracked.cancelTimer();
    this.tracked = null;
    this.opts.onEvent({
      phase: "resolved",
      gateId: event.id,
      turnId: tracked.turnId,
      state: this.endStateOf(event.reason, tracked.validUntil),
    });
  }
}
