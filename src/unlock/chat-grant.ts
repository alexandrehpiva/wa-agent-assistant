/**
 * Bypass grant from the phone, confirmed with the owner's authenticator code. Composes `UnlockServiceImpl`, the
 * code gate and the owner voices through structural PORTS: `unlock` only imports `core`, so nothing here touches
 * `secrets/` or `agent/`.
 *
 * Flow: the owner asks in natural language -> the assistant calls `wa_unlock_request` with a structured target ->
 * the DAEMON builds the exact text of what will be unlocked (`buildGrantRequestText`, no model text), stores the
 * request (a single pending one, short validity) and opens the request in the gate -> the secrets screen claims
 * the owner's message BEFORE it is stored -> `onCodeResult` receives only the outcome (id, result, counts; never
 * the code) and, with a valid code, calls `recordVerifiedGrant` and sends the human confirmation with the lock
 * marker. The model never sees the code: it does not even enter this module.
 *
 * What the daemon CAN know and the tool requires (refusal in every other case):
 *  - the calling run exists, belongs to the main assistant, was triggered by the owner's own message in their own
 *    chat (`owner_chat`; notify wake-ups and routines never) and is NOT tainted (no session content, page, other
 *    person's text or session-reading tool output entered it, per the server's taint rule);
 *  - the target is resolved by the daemon (catalog name or UUID; ambiguous or unknown is refused, and never the
 *    main conversation); the expiry is bounded; the owner has the authenticator app configured and is not locked out;
 *  - there is at most one pending request, with a short validity.
 * What the daemon CANNOT know: whether the structured target the model chose really reflects the owner's words (a
 * model fooled in a clean run, or a message the owner forwarded without reading, looks the same as a legitimate
 * request), nor whether the text typed by the owner was written by them. That is why the final defense is the request
 * text, built by the daemon with the real target, scope and expiry, and the single-use code that only the owner's
 * app produces. Declared residual risk: the owner may type the code without reading the text.
 *
 * Revoking and listing need no code and also work for a tainted run (they only reduce power or read state).
 */
import { createHash, randomUUID } from "node:crypto";
import type { Clock } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import {
  buildGrantRequestText,
  buildRevokedText,
  describeExpiry,
  describeUnlockedThing,
  type MarkerTarget,
  markOwnerText,
  STANDING_SESSIONS_ID,
  sanitizeDisplayName,
  shortCodeFor,
} from "./marker.js";
import type { ListedUnlock, UnlockServiceImpl } from "./service.js";
import type { SqliteUnlockStore, UnlockRequestRecord } from "./store.js";

// ---- ports -------------------------------------------------------------------------------------------------

/** Who triggered the run calling the tool. Only `owner_chat` may request an unlock. */
export const CHAT_GRANT_TRIGGERS = ["owner_chat", "notify_wake", "routine", "other"] as const;
export type ChatGrantTrigger = (typeof CHAT_GRANT_TRIGGERS)[number];

export interface GrantRunContext {
  /** Server truth (`agent_runs.tainted`), never declared by the model. */
  tainted: boolean;
  trigger: ChatGrantTrigger;
}

export interface RunContextLookup {
  /** `null` = unknown or already finished run (the tool refuses). */
  get(runId: string): GrantRunContext | null;
}

export type ResolvedSession =
  | { status: "found"; id: string; name: string }
  | { status: "none" }
  | { status: "ambiguous"; names: string[]; candidates?: { id: string; name: string }[] };

/**
 * The target of a request made by a tainted run must come from the owner's own words (a spoken name, a quote, a
 * reply to a numbered card or the last target they pinned). What decides is the daemon's conversation thread
 * (`ConversationService.authorizeUnlock`), never the model's text.
 */
export type OwnerTargetVerdict = { ok: true } | { ok: false; message: string; candidates: string[] };

export interface OwnerTargetCheck {
  check(runId: string, sessionId: string): Promise<OwnerTargetVerdict>;
}

export interface SessionDirectory {
  /** Resolves a catalog name or UUID to a session; the daemon decides, the model only passes the text. */
  resolve(ref: string): ResolvedSession | Promise<ResolvedSession>;
}

/** Subset of the `TotpGate` used by this module; the integrator passes the real instance. */
export interface GrantCodeGate {
  openRequest(request: { id: string; validUntil: number }): { superseded: string | null };
  cancelRequest(id: string): boolean;
  pendingRequest(now?: number): { id: string; validUntil: number } | null;
  status(): { enrolled: boolean; lockedUntil: number | null };
}

/** Subset of the `CodeIntakeEvent` read by this module. Never carries the code. */
export interface GrantIntakeEvent {
  requestId: string | null;
  outcome:
    | "accepted"
    | "wrong"
    | "replayed"
    | "locked"
    | "not_enrolled"
    | "malformed"
    | "no_request"
    | "expired"
    | "unavailable";
  chatJid: string;
  messageId: string;
  justLocked?: boolean;
}

/** Owner-voice situations used by this module; the values are those of `PromptSituation`. */
export const GRANT_VOICE_SITUATIONS = [
  "code_accepted",
  "code_accepted_delete_failed",
  "code_wrong",
  "code_locked_out",
  "code_replayed",
] as const;
export type GrantVoiceSituation = (typeof GRANT_VOICE_SITUATIONS)[number];

export interface GrantVoice {
  render(
    situation: GrantVoiceSituation,
    options: { requestId: string; params?: Record<string, string> },
  ): string;
}

export interface OwnerChannel {
  /** Sends to the owner's own chat. The text already comes ready from the daemon. */
  sendToOwner(text: string): Promise<{ messageId: string | null }>;
}

export type MessageDeletion = "deleted" | "failed";

export interface ScrubOutcomePort {
  /** Waits for the outcome of deleting the code message (scrub ledger). */
  outcomeOf(chatJid: string, messageId: string): Promise<MessageDeletion>;
}

// ---- own texts (what the owner voices do not cover) ----------------------------------------------------------------

export const OWN_TEXT_SITUATIONS = ["request_gone", "not_enrolled", "unavailable", "grant_failed"] as const;
export type OwnTextSituation = (typeof OWN_TEXT_SITUATIONS)[number];

export const OWN_TEXTS: Readonly<Record<OwnTextSituation, readonly string[]>> = {
  request_gone: [
    "That unlock request is no longer waiting for a code. If you still want it, ask me again.",
    "Time ran out and I have nothing waiting for the code anymore. Ask me again if you still want it.",
    "There is no unlock request waiting here anymore. If you want, ask me again.",
    "That request got left behind and no longer expects a code. Let me know if you want to redo it.",
    "Oops, that request ran out of time. If you still need it, just ask me again.",
  ],
  not_enrolled: [
    "I don't have your authenticator app set up yet. On the Mac, run the code setup command and scan the QR.",
    "Your authenticator app hasn't been set up with me yet. Do the setup on the Mac, scanning the QR, and ask me again.",
    "I couldn't find any authenticator app set up. Just set it up on the Mac (takes about 2 minutes) and ask me again.",
    "The confirmation code still needs to be set up on the Mac. After that I'll accept the 6 digits here.",
    "Without an authenticator app set up I can't check the code. Set it up on the Mac and call me again.",
  ],
  unavailable: [
    "I couldn't check the code right now, the Mac's password vault didn't respond. Try again in a moment.",
    "There was a problem reading what I need to check on the Mac. Send the code again in a moment.",
    "I couldn't verify right now because the Mac's password vault didn't open. Send me the code again shortly.",
    "Something failed while checking the code on the Mac. Wait a bit and try again.",
    "I couldn't check the code this time, the Mac didn't allow access. Try again in a moment.",
  ],
  grant_failed: [
    "The code was right, but I couldn't unlock. Ask me again and I'll retry.",
    "I checked the code, but something prevented the unlock. Please ask me again.",
    "Right code, but the unlock didn't go through. Can you ask me again?",
    "The code worked, but I couldn't finish unlocking. Ask me once more.",
    "The code check passed, but the unlock failed. Ask me again and I'll redo it.",
  ],
};

function hashIndex(requestId: string, situation: string, count: number): number {
  return createHash("sha256").update(`${situation}|${requestId}`).digest().readUInt32BE(0) % count;
}

/** Own voice: deterministic by request id, never the same phrasing twice in a row for the same situation. */
class OwnVoice {
  private readonly last = new Map<OwnTextSituation, { requestId: string; index: number }>();

  render(situation: OwnTextSituation, requestId: string): string {
    const pool = OWN_TEXTS[situation];
    const previous = this.last.get(situation);
    let index = hashIndex(requestId, situation, pool.length);
    if (previous?.requestId === requestId) index = previous.index;
    else if (previous && previous.index === index) index = (index + 1) % pool.length;
    this.last.set(situation, { requestId, index });
    return pool[index] as string;
  }
}

export const EMPTY_LIST_TEXTS: readonly string[] = [
  "Nothing is unlocked right now. All sessions ask for permission as usual.",
  "Nothing is unlocked at the moment: everything keeps asking for permission as usual.",
  "There is no bypass anywhere at the moment, everything keeps asking for permission.",
  "Nothing is unlocked for now, sessions keep asking before acting.",
  "No active unlock right now. Everything keeps asking for permission.",
];

export const NOTHING_TO_REVOKE_TEXTS: readonly string[] = [
  "That one already had no bypass, so I changed nothing.",
  "There was no bypass on that one, I left it as it was.",
  "There was no active unlock here, nothing to remove.",
  "It already had no bypass, I didn't need to change anything.",
  "Nothing to remove: it already asked for permission as usual.",
];

// ---- service types ---------------------------------------------------------------------------------------

export const GRANT_REFUSALS = [
  "no_run",
  "run_unknown",
  "tainted_run",
  "not_owner_run",
  "invalid_input",
  "unknown_session",
  "ambiguous_session",
  "main_conversation",
  "invalid_expiry",
  "expiry_required",
  "expiry_over_ceiling",
  "not_enrolled",
  "locked",
  "pending_exists",
  "send_failed",
  "target_unconfirmed",
  "confirm_card_sent",
] as const;
export type GrantRefusal = (typeof GRANT_REFUSALS)[number];

export class GrantRefusedError extends WaError {
  constructor(
    readonly reason: GrantRefusal,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(
      reason === "invalid_input" ||
        reason === "invalid_expiry" ||
        reason === "expiry_required" ||
        reason === "expiry_over_ceiling"
        ? "INVALID_INPUT"
        : "POLICY_DENIED",
      message,
      {
        reason,
        ...details,
      },
    );
  }
}

export const MIN_EXPIRY_MINUTES = 1;
export const MAX_EXPIRY_MINUTES = 365 * 24 * 60;
/**
 * Default ceiling of the expiry of an unlock requested from the chat (`assistant.unlock.maxExpiryMinutes`). It is a
 * GUARD, not a default: there is no default expiry; the assistant picks the expiry of each job (or asks) and the
 * daemon refuses anything above the ceiling.
 */
export const DEFAULT_MAX_EXPIRY_MINUTES = 12 * 60;
/**
 * Validity of the code request. Ten minutes cover opening the authenticator app without hurry (five proved too
 * short when the owner was away from the app); beyond that the gate would hold audio and photos for too long.
 */
export const DEFAULT_REQUEST_VALIDITY_MS = 10 * 60_000;
export const MIN_REQUEST_VALIDITY_MS = 60_000;
export const MAX_REQUEST_VALIDITY_MS = 15 * 60_000;

export interface UnlockRequestInput {
  /** `session`: one session by name or UUID; `all_sessions`: the standing unlock of all sessions. */
  scope: "session" | "all_sessions";
  session?: string | undefined;
  expiresInMinutes?: number | undefined;
  /**
   * "Until I revoke it" (no expiry), passed by the model from the owner's words. The code request text says "with
   * no expiry" and the code is the lock; in a tainted turn the numbered confirmation card comes first.
   */
  noExpiry?: boolean | undefined;
}

/** Validity of the "reply 1" card that precedes a wide request made by a tainted turn. */
export const CONFIRM_CARD_TTL_MS = 10 * 60_000;

/** Open numbered card: a wide request (all sessions or no expiry) that came from a tainted turn. */
export interface UnlockConfirmCard {
  id: string;
  input: UnlockRequestInput;
  at: number;
  expiresAt: number;
}

export interface UnlockRequestResult {
  requestId: string;
  code: string;
  validUntil: number;
  target: { scope: "session" | "all_sessions"; sessionId: string | null; name: string };
  expiresInSec: number | null;
  /** Instruction for the model: the daemon already asked the owner. */
  note: string;
}

export interface UnlockRevokeInput {
  scope: "session" | "all_sessions";
  session?: string | undefined;
}

export interface UnlockRevokeResult {
  revoked: number;
  /** The confirmation text was already sent to the owner by the daemon, with the marker. */
  ownerNotified: boolean;
  note: string;
}

export interface UnlockListItem {
  role: ListedUnlock["role"];
  marker: string;
  sessionId: string | null;
  expiresAt: number | null;
}

export interface UnlockListResult {
  items: UnlockListItem[];
  text: string;
}

export interface ChatGrantDeps {
  store: SqliteUnlockStore;
  unlocks: UnlockServiceImpl;
  gate: GrantCodeGate;
  clock: Clock;
  runs: RunContextLookup;
  sessions: SessionDirectory;
  owner: OwnerChannel;
  scrub: ScrubOutcomePort;
  voice: GrantVoice;
  /** The assistant's main conversation: never a target (the same function wired into `UnlockServiceImpl`). */
  isMainConversationSession?(sessionId: string): boolean;
  /**
   * Target check against the owner's own words, for a tainted run triggered by their message. Absent = a tainted
   * run never requests.
   */
  ownerTarget?: OwnerTargetCheck;
  /** Request validity; limited to 1..15 minutes. Default 10. */
  requestValidityMs?: number;
  /**
   * Expiry ceiling (minutes) of an unlock requested from the chat, read on every request (`assistant.unlock.maxExpiryMinutes`).
   * `null` = no ceiling beyond `MAX_EXPIRY_MINUTES` (and "no expiry" passes). Absent = `DEFAULT_MAX_EXPIRY_MINUTES`.
   */
  maxExpiryMinutes?: () => number | null;
  logger?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  newId?: () => string;
}

/** Default target of the standing unlock (marker "all sessions"). */
const STANDING_NAME = "all sessions";

const sayNothingToRevoke = (seed: string): string =>
  NOTHING_TO_REVOKE_TEXTS[hashIndex(seed, "nothing_to_revoke", NOTHING_TO_REVOKE_TEXTS.length)] as string;

export class ChatGrantService {
  private readonly own = new OwnVoice();
  private readonly validityMs: number;
  private readonly newId: () => string;
  /** Holds the "at most one pending" rule between the check and the storing of the request, which span the send. */
  private reserving = false;
  /** Request already reserved in the code gate and still being sent; `null` outside that interval. */
  private reservedId: string | null = null;
  /** Another module took the place of the reserved request while the message to the owner was going out. */
  private reservationLost = false;
  private cancelTimer: (() => void) | null = null;
  /**
   * Target name of each request, as the daemon resolved it when asked (the catalog may not know a brand-new session
   * yet, and the confirmation would otherwise show the short id instead of the name).
   */
  private readonly names = new Map<string, string>();
  /** Open "reply 1" card (at most one). */
  private confirmCard: UnlockConfirmCard | null = null;

  constructor(private readonly deps: ChatGrantDeps) {
    const wanted = deps.requestValidityMs ?? DEFAULT_REQUEST_VALIDITY_MS;
    this.validityMs = Math.min(MAX_REQUEST_VALIDITY_MS, Math.max(MIN_REQUEST_VALIDITY_MS, wanted));
    this.newId = deps.newId ?? randomUUID;
  }

  // ---- request -------------------------------------------------------------------------------------------

  /**
   * Creates the pending request (with no power at all) and asks the owner for the code. Refuses, without notifying
   * the owner, a run that is tainted or was not born from their message (hostile text does not gain a spam channel).
   */
  async request(input: UnlockRequestInput, runId: string | null): Promise<UnlockRequestResult> {
    const context = this.assertOwnerRun(runId);
    // A tainted run (including one that only inherited the marked history) may still REQUEST the code when the
    // request is the owner's: the target must come from their words, and what unlocks is the code, never the run.
    if (context.tainted) {
      // A wide request in a tainted turn is not proven by any word list. The structural proof is a numbered card
      // from the daemon: the owner replies 1 and only then is the code requested.
      if (input.scope === "all_sessions" || input.noExpiry === true) return this.openConfirmCard(input);
      await this.assertOwnerChoseTarget(input, runId as string);
    }
    return this.openRequest(input, runId, input.noExpiry === true);
  }

  /** Sends the "reply 1" card and returns to the model the refusal that says what happened. */
  private async openConfirmCard(input: UnlockRequestInput): Promise<never> {
    if (input.scope === "session") await this.resolveSession(input.session);
    this.parseExpiry(input.expiresInMinutes, input.noExpiry === true);
    const now = this.deps.clock.now();
    const card: UnlockConfirmCard = {
      id: this.newId(),
      input,
      at: now,
      expiresAt: now + CONFIRM_CARD_TTL_MS,
    };
    const what =
      input.scope === "all_sessions"
        ? "on all sessions"
        : `on session "${sanitizeDisplayName(input.session ?? "")}"`;
    const expiry =
      input.noExpiry === true
        ? ", with no expiry"
        : input.expiresInMinutes !== undefined
          ? `, ${describeExpiry(input.expiresInMinutes * 60)}`
          : "";
    const text = `Request to unlock bypass ${what}${expiry}, made in a turn that read third-party content. If you asked for it, reply 1 and I'll ask for the authenticator code. If you didn't, ignore this.`;
    const sent = await this.tell(text);
    if (!sent)
      throw new GrantRefusedError("send_failed", "Could not send the confirmation card; nothing was asked.");
    this.confirmCard = card;
    throw new GrantRefusedError(
      "confirm_card_sent",
      "confirm_card_sent: this turn read third-party content, so for a wide unlock (all sessions or no expiry) the daemon sent the owner a numbered card; he answers 1 (or in his own words) and only then the daemon asks for the code. End your turn with an empty answer; never ask him to type anything.",
      { ownerNotified: true },
    );
  }

  /** Open confirmation card, without third-party text (for the card interpreter). */
  pendingConfirmCard(): { id: string; expiresAt: number } | null {
    const card = this.confirmCard;
    if (!card) return null;
    if (this.deps.clock.now() >= card.expiresAt) {
      this.confirmCard = null;
      return null;
    }
    return { id: card.id, expiresAt: card.expiresAt };
  }

  /**
   * Answer to the card: `yes` requests the code (same path and same locks as always), `no` closes the card. Checks
   * that the id is the open card's and that it has not expired. Returns the daemon text for the owner, or `null`
   * when the code request itself already spoke to them.
   */
  async answerConfirmCard(id: string, yes: boolean): Promise<string | null> {
    const card = this.confirmCard;
    if (!card || card.id !== id || this.deps.clock.now() >= card.expiresAt) {
      if (card && this.deps.clock.now() >= card.expiresAt) this.confirmCard = null;
      return "That unlock card is no longer open.";
    }
    this.confirmCard = null;
    if (!yes) return "Alright, I did not request any unlock.";
    try {
      await this.openRequest(card.input, null, card.input.noExpiry === true);
      return null;
    } catch (error) {
      if (error instanceof GrantRefusedError && error.details?.ownerNotified === true) return null;
      return "I could not ask for the code right now.";
    }
  }

  /** Structural answer to the card: the digit 1 alone, with the card open. `null` = not about the card. */
  matchConfirmDigit(text: string): (() => Promise<string | null>) | null {
    const card = this.pendingConfirmCard();
    if (!card || text.trim() !== "1") return null;
    return () => this.answerConfirmCard(card.id, true);
  }

  /** A tainted run only requests for a session the owner themselves pointed at. */
  private async assertOwnerChoseTarget(input: UnlockRequestInput, runId: string): Promise<void> {
    const check = this.deps.ownerTarget;
    if (!check) {
      throw new GrantRefusedError(
        "tainted_run",
        "This run read untrusted content, so it cannot request an unlock.",
      );
    }
    const session = await this.resolveSession(input.session);
    const verdict = await check.check(runId, session.id);
    if (!verdict.ok) {
      throw new GrantRefusedError("target_unconfirmed", verdict.message, {
        candidates: verdict.candidates.slice(0, 3),
      });
    }
  }

  private async openRequest(
    input: UnlockRequestInput,
    runId: string | null,
    noExpiry: boolean,
  ): Promise<UnlockRequestResult> {
    if (input.scope !== "session" && input.scope !== "all_sessions") {
      throw new GrantRefusedError("invalid_input", "scope must be `session` or `all_sessions`");
    }
    const expiresInSec = this.parseExpiry(input.expiresInMinutes, noExpiry);
    const resolved = await this.resolveTarget(input);
    const requestId = this.newId();
    const gateStatus = this.deps.gate.status();
    if (!gateStatus.enrolled) {
      await this.tell(this.own.render("not_enrolled", requestId));
      throw new GrantRefusedError(
        "not_enrolled",
        "The confirmation code is not set up; the owner was told how.",
        {
          ownerNotified: true,
        },
      );
    }
    const now = this.deps.clock.now();
    if (gateStatus.lockedUntil !== null && now < gateStatus.lockedUntil) {
      await this.tell(this.deps.voice.render("code_locked_out", { requestId }));
      throw new GrantRefusedError("locked", "Confirmation codes are locked after repeated errors.", {
        ownerNotified: true,
      });
    }
    // From here until the request is stored there is no `await` outside the send, and `reserving` covers the send.
    if (this.reserving || this.pendingNow(now).length > 0 || this.deps.gate.pendingRequest(now)) {
      throw new GrantRefusedError(
        "pending_exists",
        "Another unlock request is already waiting for its code. The owner was already asked for it: do not tell him it failed and do not ask again.",
      );
    }
    this.reserving = true;
    // The gate slot is reserved BEFORE the send (the check above and this line have no `await` between them), so
    // that no other module opens a request during the send and gets silently replaced afterwards.
    this.reservedId = requestId;
    this.reservationLost = false;
    this.deps.gate.openRequest({ id: requestId, validUntil: now + this.validityMs });
    try {
      const marker: MarkerTarget = resolved.marker;
      const text = buildGrantRequestText(marker, expiresInSec, requestId);
      let sent: { messageId: string | null };
      try {
        sent = await this.deps.owner.sendToOwner(text);
      } catch (error) {
        this.deps.gate.cancelRequest(requestId);
        this.deps.logger?.warn({ errorClass: errorClass(error) }, "unlock request: could not ask the owner");
        throw new GrantRefusedError(
          "send_failed",
          "Could not ask the owner for the code; nothing was requested.",
        );
      }
      if (this.reservationLost) {
        // Another module opened its own request during the send: theirs wins, ours no longer accepts a code.
        this.deps.logger?.warn({ requestId }, "unlock request: gate slot taken while sending");
        throw new GrantRefusedError(
          "pending_exists",
          "Another confirmation request took the place of this one while it was being sent. The owner was told only the newest request counts: do not ask again until it ends.",
        );
      }
      const at = this.deps.clock.now();
      const validUntil = at + this.validityMs;
      const record: UnlockRequestRecord = {
        id: requestId,
        code: shortCodeFor(requestId),
        targetKind: resolved.target.kind,
        targetId: resolved.target.id,
        requestedExpiresSec: expiresInSec,
        state: "pending",
        requestedAt: at,
        validUntil,
        requestedByRunId: runId,
        requestMessageId: sent.messageId,
        decidedAt: null,
      };
      this.deps.store.insertRequest(record);
      this.names.set(requestId, resolved.name);
      if (this.names.size > 50) this.names.delete(this.names.keys().next().value as string);
      this.deps.gate.openRequest({ id: requestId, validUntil }); // same id: only extends the validity
      this.armExpiry(requestId, validUntil);
      this.deps.logger?.info(
        { requestId, targetKind: record.targetKind, expiresInSec, validUntil },
        "unlock request opened",
      );
      return {
        requestId,
        code: record.code,
        validUntil,
        target: { scope: input.scope, sessionId: resolved.sessionId, name: resolved.name },
        expiresInSec,
        note: "The daemon already asked the owner for the authenticator code, naming the session and the expiry. End your turn with an EMPTY final answer (no text at all) unless the owner asked something else in this message; then answer only that. Never mention the code, never ask whether he wants it, never repeat the ask and never request it again until this one ends.",
      };
    } finally {
      this.reserving = false;
      this.reservedId = null;
    }
  }

  /**
   * Another module opened a code request and the gate discarded ours: the stored request can no longer be
   * accepted, so it leaves `pending` (otherwise "already has a pending one" would block for the whole validity).
   */
  dropSuperseded(requestId: string): boolean {
    if (this.reservedId !== null && requestId === this.reservedId) {
      this.reservationLost = true;
      return true;
    }
    const now = this.deps.clock.now();
    const stillPending = this.deps.store.pendingRequests(now).some((r) => r.id === requestId);
    if (!stillPending) return false;
    this.deps.store.decideRequest(requestId, "cancelled", now);
    this.clearTimer();
    return true;
  }

  /** Cancels the pending request (daemon start, `/cancel`). */
  cancelPending(): number {
    const now = this.deps.clock.now();
    let n = 0;
    for (const request of this.deps.store.pendingRequests(now)) {
      if (this.deps.store.decideRequest(request.id, "cancelled", now)) n++;
      this.deps.gate.cancelRequest(request.id);
    }
    this.clearTimer();
    return n;
  }

  /**
   * Daemon start: the gate keeps the request in memory only, so every pending request in the database is orphaned
   * (a new code would have nowhere to be accepted). They become `cancelled`.
   */
  cancelStalePending(): number {
    return this.cancelPending();
  }

  // ---- code result ------------------------------------------------------------------------------

  /**
   * Outcome of a message claimed by the secrets screen (`TotpSecretScreen.onResult`). `false` = the request does
   * not belong to this module. Carries only ids and counts, never the code.
   */
  async onCodeResult(event: GrantIntakeEvent): Promise<boolean> {
    const request = event.requestId === null ? null : this.deps.store.getRequest(event.requestId);
    if (event.requestId !== null && request === null) return false;
    const seed = request?.id ?? event.requestId ?? event.messageId;
    const now = this.deps.clock.now();
    const pending = request?.state === "pending";
    switch (event.outcome) {
      case "accepted":
        await this.onAccepted(event, request);
        return true;
      case "wrong":
      case "locked":
        if (event.outcome === "locked" || event.justLocked === true) {
          if (request && pending) this.finish(request.id, "cancelled", now);
          await this.tell(this.deps.voice.render("code_locked_out", { requestId: seed }));
        } else {
          await this.tell(this.deps.voice.render("code_wrong", { requestId: seed }));
        }
        return true;
      case "malformed":
        await this.tell(this.deps.voice.render("code_wrong", { requestId: seed }));
        return true;
      case "replayed":
        await this.tell(this.deps.voice.render("code_replayed", { requestId: seed }));
        return true;
      case "not_enrolled":
        if (request && pending) this.finish(request.id, "cancelled", now);
        await this.tell(this.own.render("not_enrolled", seed));
        return true;
      case "unavailable":
        await this.tell(this.own.render("unavailable", seed));
        return true;
      case "expired":
      case "no_request":
        if (request && pending) this.finish(request.id, "expired", now);
        await this.tell(this.own.render("request_gone", seed));
        return true;
    }
  }

  private async onAccepted(event: GrantIntakeEvent, found: UnlockRequestRecord | null): Promise<void> {
    const now = this.deps.clock.now();
    // Single use of the request: only a still-pending request becomes an unlock.
    const request = found !== null && found.state === "pending" ? found : null;
    if (request === null) {
      await this.tell(this.own.render("request_gone", found?.id ?? event.messageId));
      return;
    }
    try {
      this.deps.unlocks.recordVerifiedGrant({
        target: { kind: request.targetKind, id: request.targetId },
        expiresInSec: request.requestedExpiresSec,
      });
    } catch (error) {
      this.finish(request.id, "cancelled", now);
      this.deps.logger?.warn({ requestId: request.id, errorClass: errorClass(error) }, "unlock grant failed");
      await this.tell(this.own.render("grant_failed", request.id));
      return;
    }
    this.finish(request.id, "granted", now);
    const base = this.markerOf(request.targetKind, request.targetId);
    const target: MarkerTarget = { ...base, name: this.names.get(request.id) ?? base.name ?? null };
    const unlocks = `the bypass ${describeUnlockedThing(target).on}, ${describeExpiry(request.requestedExpiresSec)}`;
    let deletion: MessageDeletion = "failed";
    try {
      deletion = await this.deps.scrub.outcomeOf(event.chatJid, event.messageId);
    } catch {
      // no reliable outcome: the owner is told as if the deletion had failed (the safest claim)
    }
    const text = this.deps.voice.render(
      deletion === "deleted" ? "code_accepted" : "code_accepted_delete_failed",
      { requestId: request.id, params: { unlocks } },
    );
    await this.tell(markOwnerText(text, target));
  }

  // ---- revoke and list (no code) ----------------------------------------------------------------------

  async revoke(input: UnlockRevokeInput, runId: string | null): Promise<UnlockRevokeResult> {
    this.assertOwnerRun(runId);
    return this.doRevoke(input);
  }

  private async doRevoke(input: UnlockRevokeInput): Promise<UnlockRevokeResult> {
    const now = this.deps.clock.now();
    let selector: { targetKind: "session" | "run_kind"; targetId: string };
    let target: MarkerTarget;
    if (input.scope === "all_sessions") {
      selector = { targetKind: "run_kind", targetId: STANDING_SESSIONS_ID };
      target = { kind: "run_kind", id: STANDING_SESSIONS_ID, name: STANDING_NAME };
    } else if (input.scope === "session") {
      const resolved = await this.resolveSession(input.session);
      selector = { targetKind: "session", targetId: resolved.id };
      target = { kind: "session", id: resolved.id, name: resolved.name };
    } else {
      throw new GrantRefusedError("invalid_input", "scope must be `session` or `all_sessions`");
    }
    const revoked = await this.deps.unlocks.revoke(selector, now);
    const text = revoked > 0 ? buildRevokedText(target) : sayNothingToRevoke(`${selector.targetId}|${now}`);
    const ownerNotified = await this.tell(text);
    return {
      revoked,
      ownerNotified,
      note: ownerNotified
        ? "The daemon already confirmed this to the owner; do not repeat the confirmation."
        : "The confirmation could not be sent to the owner; tell him in your own words.",
    };
  }

  list(): UnlockListResult {
    const now = this.deps.clock.now();
    const described = this.deps.unlocks.listDescribed(now);
    const items: UnlockListItem[] = described.map((row) => ({
      role: row.role,
      marker: row.marker,
      sessionId:
        row.role === "exclusion"
          ? row.excludedSessionId
          : row.record.targetKind === "session"
            ? row.record.targetId
            : null,
      expiresAt: row.record.expiresAt,
    }));
    if (described.length === 0) {
      const text = EMPTY_LIST_TEXTS[hashIndex(`${now}`, "empty_list", EMPTY_LIST_TEXTS.length)] as string;
      return { items, text };
    }
    const lines = described.map((row) => {
      const remaining =
        row.record.expiresAt === null
          ? "with no expiry"
          : `still valid ${describeExpiry(Math.max(60, Math.round((row.record.expiresAt - now) / 1000)))}`;
      return row.role === "exclusion" ? row.marker : `${row.marker}, ${remaining}`;
    });
    return { items, text: `This is unlocked right now:\n${lines.join("\n")}` };
  }

  // ---- internals -------------------------------------------------------------------------------------

  /**
   * Refuses a run that is unknown or was not born from the owner's message in their own chat. Taint is decided by
   * the caller (requesting needs a target pointed at by the owner; revoking and listing always work).
   */
  private assertOwnerRun(runId: string | null): GrantRunContext {
    if (runId === null) throw new GrantRefusedError("no_run", "Only an assistant run can use this tool.");
    const context = this.deps.runs.get(runId);
    if (context === null) throw new GrantRefusedError("run_unknown", "This run is not active.");
    if (context.trigger !== "owner_chat") {
      throw new GrantRefusedError(
        "not_owner_run",
        "Only a run started by the owner's own message in his chat may use this tool.",
        { trigger: context.trigger },
      );
    }
    return context;
  }

  /**
   * Unlock expiry in seconds (`null` = no expiry). There is no default: without `expiresInMinutes` or `noExpiry`
   * the daemon refuses with `expiry_required` and the assistant picks the expiry from the job or asks the owner.
   * Above the configured ceiling (or "no expiry" with a ceiling) it refuses with `expiry_over_ceiling`; it never
   * clips on its own.
   */
  private parseExpiry(minutes: number | undefined, noExpiry: boolean): number | null {
    const ceiling = this.ceilingMinutes();
    if (noExpiry) {
      if (ceiling === null) return null;
      throw new GrantRefusedError(
        "expiry_over_ceiling",
        `expiry_over_ceiling: nothing was asked. An unlock with no expiry is above the owner's ceiling of ${ceiling} minutes (assistant.unlock.maxExpiryMinutes). Pick a duration for this job of at most ${ceiling} minutes, or tell the owner in one short sentence that the longest you can ask for is ${describeExpiry(ceiling * 60)} and ask how long he wants.`,
        { maxExpiryMinutes: ceiling },
      );
    }
    if (minutes === undefined) {
      throw new GrantRefusedError(
        "expiry_required",
        `expiry_required: nothing was asked. There is no default duration: every unlock needs one chosen for the job. If the owner gave a duration, pass it. If he asked for a job (research, download, a routine, a change), pass expiresInMinutes sized to that job (its size and nature, with a little slack)${ceiling === null ? "" : `, at most ${ceiling}`}. If there is no job context (he only asked to create or unlock a session), ask him in one short sentence for how long to leave it unlocked and call again with his answer.`,
        ceiling === null ? {} : { maxExpiryMinutes: ceiling },
      );
    }
    if (!Number.isInteger(minutes) || minutes < MIN_EXPIRY_MINUTES || minutes > MAX_EXPIRY_MINUTES) {
      throw new GrantRefusedError(
        "invalid_expiry",
        "expiresInMinutes must be a whole number from 1 to 525600.",
      );
    }
    if (ceiling !== null && minutes > ceiling) {
      throw new GrantRefusedError(
        "expiry_over_ceiling",
        `expiry_over_ceiling: nothing was asked. ${minutes} minutes is above the owner's ceiling of ${ceiling} minutes (assistant.unlock.maxExpiryMinutes). Call again with at most ${ceiling} minutes if that is enough for the job; otherwise tell the owner in one short sentence that the longest you can ask for is ${describeExpiry(ceiling * 60)}.`,
        { maxExpiryMinutes: ceiling },
      );
    }
    return minutes * 60;
  }

  private ceilingMinutes(): number | null {
    if (!this.deps.maxExpiryMinutes) return DEFAULT_MAX_EXPIRY_MINUTES;
    const value = this.deps.maxExpiryMinutes();
    if (value === null) return null;
    return Number.isInteger(value) && value >= MIN_EXPIRY_MINUTES
      ? Math.min(value, MAX_EXPIRY_MINUTES)
      : DEFAULT_MAX_EXPIRY_MINUTES;
  }

  private async resolveSession(ref: string | undefined): Promise<{ id: string; name: string }> {
    if (typeof ref !== "string" || ref.trim().length === 0 || ref.length > 200) {
      throw new GrantRefusedError("invalid_input", "`session` must be the session name or id.");
    }
    const found = await this.deps.sessions.resolve(ref.trim());
    if (found.status === "none")
      throw new GrantRefusedError("unknown_session", "No session matches that name or id.");
    if (found.status === "ambiguous") {
      throw new GrantRefusedError(
        "ambiguous_session",
        "More than one session matches; ask the owner which one.",
        {
          candidates: found.names.slice(0, 10),
        },
      );
    }
    if (this.deps.isMainConversationSession?.(found.id.toLowerCase())) {
      throw new GrantRefusedError(
        "main_conversation",
        "The main assistant conversation can never be unlocked.",
      );
    }
    return { id: found.id.toLowerCase(), name: found.name };
  }

  private async resolveTarget(input: UnlockRequestInput): Promise<{
    target: { kind: "session" | "run_kind"; id: string };
    marker: MarkerTarget;
    sessionId: string | null;
    name: string;
  }> {
    if (input.scope === "all_sessions") {
      return {
        target: { kind: "run_kind", id: STANDING_SESSIONS_ID },
        marker: { kind: "run_kind", id: STANDING_SESSIONS_ID, name: STANDING_NAME },
        sessionId: null,
        name: STANDING_NAME,
      };
    }
    const session = await this.resolveSession(input.session);
    return {
      target: { kind: "session", id: session.id },
      marker: { kind: "session", id: session.id, name: session.name },
      sessionId: session.id,
      name: session.name,
    };
  }

  private markerOf(kind: "session" | "routine" | "run_kind", id: string): MarkerTarget {
    if (kind === "run_kind" && id === STANDING_SESSIONS_ID) return { kind, id, name: STANDING_NAME };
    return this.deps.unlocks.markerTarget({ kind, id });
  }

  private pendingNow(now: number): UnlockRequestRecord[] {
    return this.deps.store.pendingRequests(now);
  }

  private finish(requestId: string, state: "granted" | "cancelled" | "expired", now: number): void {
    this.deps.store.decideRequest(requestId, state, now);
    this.deps.gate.cancelRequest(requestId);
    this.clearTimer();
  }

  private armExpiry(requestId: string, validUntil: number): void {
    this.clearTimer();
    this.cancelTimer = this.deps.clock.setTimer(
      () => {
        const now = this.deps.clock.now();
        this.deps.store.decideRequest(requestId, "expired", now);
        this.deps.gate.cancelRequest(requestId);
        this.cancelTimer = null;
      },
      Math.max(0, validUntil - this.deps.clock.now()),
    );
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private async tell(text: string): Promise<boolean> {
    try {
      await this.deps.owner.sendToOwner(text);
      return true;
    } catch (error) {
      this.deps.logger?.warn({ errorClass: errorClass(error) }, "unlock: could not message the owner");
      return false;
    }
  }
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function createChatGrantService(deps: ChatGrantDeps): ChatGrantService {
  return new ChatGrantService(deps);
}
