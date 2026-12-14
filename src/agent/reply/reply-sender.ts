/**
 * Assistant reply sender. The daemon's only text path to the own chat: it redacts secrets, splits into parts,
 * prefixes with the signature (empty by default), pre-assigns the ids, registers ALL parts in the ledger BEFORE
 * sending (echo race: registration is idempotent, so the `WaService` hook can register again with no effect),
 * applies the per-reply limiter and, if WhatsApp drops, keeps the reply pending and resends on reconnect for up to
 * 10 minutes.
 *
 * Ordering guarantees: replies go out in arrival order (single queue); a reply interrupted midway resumes at the
 * next part, reusing the same ids.
 */
import { randomBytes } from "node:crypto";
import type {
  Clock,
  LedgerPurpose,
  OutboundLedger,
  ReplySender,
  SelfChatSender,
} from "../../core/agent-ports.js";
import { sanitizeOutboundText } from "../../core/sanitize-outbound.js";
import { defaultRedactor, type Redactor } from "./redactor.js";
import { DEFAULT_MAX_PART_CHARS, DEFAULT_MAX_PARTS, splitReply } from "./split.js";

/** No prefix: replies carry no bot signature; loops are stopped by the id ledger, not by a signature. */
export const DEFAULT_REPLY_PREFIX = "";
export const DEFAULT_REPLIES_PER_MINUTE = 12;
/** Longest a pending reply is kept (reconnect window of up to 10 minutes). */
export const PENDING_REPLY_TTL_MS = 10 * 60_000;
const DEFAULT_RETRY_INTERVAL_MS = 5_000;
const LIMITER_WINDOW_MS = 60_000;

/** `internal_error`: local failure (ledger or audit, for example SQLITE_BUSY); the reply stays and is resent. */
export type PendingReason = "send_failed" | "not_connected" | "rate_limited" | "internal_error";

export type ReplyAuditEvent =
  | { type: "reply_redacted"; runId: string | null; redactions: number; counts: Record<string, number> }
  | { type: "reply_sent"; runId: string | null; parts: number }
  | { type: "reply_pending"; runId: string | null; reason: PendingReason }
  | { type: "reply_dropped"; runId: string | null; reason: "expired"; unsentParts: number };

/** Human-like pacing of replies. Absent in `ReplySenderDeps.pacing` = no pacing. */
export interface ReplyPacingOptions {
  /** Random delay before each reply, in ms (default 1000 to 3500, scaled by text length). */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Minimum gap between the end of one send and the start of the next (default 3 s). */
  minGapMs?: number;
  /** Replies of the same kind within this window become a single message (default 5 s). */
  coalesceWindowMs?: number;
  /** The same text is not sent twice within this window (default 10 min); the second is suppressed. */
  dedupeWindowMs?: number;
  /** Randomness source in [0, 1), injectable in tests (default `Math.random`). */
  random?: () => number;
  /** Typing presence around the delay (a failure is ignored). */
  setTyping?: (state: "composing" | "paused") => Promise<unknown> | unknown;
}

export const DEFAULT_PACING_MIN_DELAY_MS = 1_000;
export const DEFAULT_PACING_MAX_DELAY_MS = 3_500;
export const DEFAULT_PACING_MIN_GAP_MS = 3_000;
export const DEFAULT_PACING_COALESCE_MS = 5_000;
export const DEFAULT_PACING_DEDUPE_MS = 10 * 60_000;
/** Text of this length or more uses the maximum delay as its center. */
const PACING_FULL_LENGTH_CHARS = 200;

export interface ReplySenderDeps {
  sender: SelfChatSender;
  ledger: OutboundLedger;
  clock: Clock;
  /** Default: the global redactor from `redactor.ts`. */
  redactor?: Redactor;
  /** Audit without content (only counts and reasons). */
  audit?: (event: ReplyAuditEvent) => void;
  /** Message id generator; the default follows the WhatsApp id format. */
  newMessageId?: () => string;
  /** `assistant.replyPrefix`. */
  prefix?: string;
  maxPartChars?: number;
  maxParts?: number;
  /** `assistant.limits.repliesPerMinute`: replies (not parts) per minute. */
  repliesPerMinute?: number;
  pendingTtlMs?: number;
  retryIntervalMs?: number;
  /** Optional human-like pacing; without it the behavior is the usual one (immediate send). */
  pacing?: ReplyPacingOptions;
}

export interface ReplySenderHandle extends ReplySender {
  /** Signals that WhatsApp reconnected: tries to drain the pending queue now. */
  notifyConnected(): Promise<void>;
  /** Replies still waiting to be sent (includes a partially sent one). */
  pendingCount(): number;
  /** Cancels the retry timer. */
  dispose(): void;
}

interface Part {
  id: string;
  text: string;
  sent: boolean;
}

interface PendingReply {
  runId: string | null;
  /** Already redacted text (without prefix), to rebuild the parts when coalescing. */
  text: string;
  /** Pacing (delay and minimum gap) already satisfied for this reply. */
  paced: boolean;
  purpose: LedgerPurpose;
  /** Owner message the reply originated from (the echo carries the voice note); `null` otherwise. */
  sourceMessageId: string | null;
  /** The owner message the first part quotes, or `null`. */
  quotedId: string | null;
  parts: Part[];
  enqueuedAt: number;
  /** Already counted by the limiter (counted once per reply, not per part). */
  counted: boolean;
  /** Already registered all parts in the ledger. */
  registered: boolean;
  failureReason: PendingReason | null;
}

/** WhatsApp-format id for device messages (`3EB0` + 18 uppercase hex). */
function defaultMessageId(): string {
  return `3EB0${randomBytes(9).toString("hex").toUpperCase()}`;
}

export function createReplySender(deps: ReplySenderDeps): ReplySenderHandle {
  const redactor = deps.redactor ?? defaultRedactor;
  const prefix = deps.prefix ?? DEFAULT_REPLY_PREFIX;
  const maxPartChars = deps.maxPartChars ?? DEFAULT_MAX_PART_CHARS;
  const maxParts = deps.maxParts ?? DEFAULT_MAX_PARTS;
  const repliesPerMinute = deps.repliesPerMinute ?? DEFAULT_REPLIES_PER_MINUTE;
  const ttl = deps.pendingTtlMs ?? PENDING_REPLY_TTL_MS;
  const retryInterval = deps.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const newMessageId = deps.newMessageId ?? defaultMessageId;

  const pacing = deps.pacing;
  const random = pacing?.random ?? Math.random;
  const minDelay = pacing?.minDelayMs ?? DEFAULT_PACING_MIN_DELAY_MS;
  const maxDelay = Math.max(minDelay, pacing?.maxDelayMs ?? DEFAULT_PACING_MAX_DELAY_MS);
  const minGap = pacing?.minGapMs ?? DEFAULT_PACING_MIN_GAP_MS;
  const coalesceWindow = pacing?.coalesceWindowMs ?? DEFAULT_PACING_COALESCE_MS;
  const dedupeWindow = pacing?.dedupeWindowMs ?? DEFAULT_PACING_DEDUPE_MS;
  /** Texts sent (or queued) and when; only with pacing on. */
  const recentTexts = new Map<string, number>();
  let lastSendEndedAt: number | null = null;

  const queue: PendingReply[] = [];
  /** Instants of the replies started within the last 1-minute window. */
  let started: number[] = [];
  let cancelTimer: (() => void) | null = null;
  let chain: Promise<void> = Promise.resolve();

  function clearTimer(): void {
    cancelTimer?.();
    cancelTimer = null;
  }

  function scheduleRetry(delayMs: number): void {
    clearTimer();
    cancelTimer = deps.clock.setTimer(() => {
      cancelTimer = null;
      void drain();
    }, delayMs);
  }

  /** Delay until the limiter allows a new reply. */
  function limiterWaitMs(now: number): number {
    started = started.filter((t) => now - t < LIMITER_WINDOW_MS);
    if (started.length < repliesPerMinute) return 0;
    const oldest = started[0] ?? now;
    return Math.max(1, oldest + LIMITER_WINDOW_MS - now);
  }

  /**
   * Drains the queue. A local exception (ledger/audit throwing) NEVER escapes: this loop also runs in the resend
   * timer (`void drain()`), where a loose rejection would take the daemon down. The reply at the head stays
   * pending and the resend is rescheduled; the TTL discards it if the problem persists.
   */
  async function processQueue(): Promise<void> {
    try {
      await processQueueUnsafe();
    } catch {
      const head = queue[0];
      if (head) {
        try {
          markPending(head, "internal_error");
        } catch {
          // the audit itself failed: carry on with the rescheduling only
        }
        scheduleRetry(retryInterval);
      }
    }
  }

  async function processQueueUnsafe(): Promise<void> {
    clearTimer();
    while (queue.length > 0) {
      const reply = queue[0] as PendingReply;
      const now = deps.clock.now();

      if (now - reply.enqueuedAt > ttl) {
        queue.shift();
        deps.audit?.({
          type: "reply_dropped",
          runId: reply.runId,
          reason: "expired",
          unsentParts: reply.parts.filter((p) => !p.sent).length,
        });
        continue;
      }

      const jid = deps.sender.selfJid();
      if (jid === null) {
        markPending(reply, "not_connected");
        scheduleRetry(retryInterval);
        return;
      }

      if (!reply.counted) {
        const wait = limiterWaitMs(now);
        if (wait > 0) {
          markPending(reply, "rate_limited");
          scheduleRetry(Math.min(wait, retryInterval));
          return;
        }
        started.push(now);
        reply.counted = true;
      }

      if (pacing && !reply.paced) {
        await pace(reply);
        reply.paced = true;
        continue;
      }

      if (!reply.registered) {
        // All parts enter the ledger before the first send (the echo may arrive before the call returns).
        for (const part of reply.parts) {
          deps.ledger.register({
            messageId: part.id,
            chatJid: jid,
            purpose: reply.purpose,
            runId: reply.runId,
            sourceMessageId: reply.sourceMessageId,
          });
        }
        reply.registered = true;
      }

      for (const [index, part] of reply.parts.entries()) {
        if (part.sent) continue;
        try {
          await deps.sender.sendSelfText({
            text: part.text,
            messageId: part.id,
            purpose: reply.purpose,
            // Only the first part carries the quote: the rest follow it in the chat.
            ...(index === 0 && reply.quotedId !== null ? { quotedId: reply.quotedId } : {}),
          });
          part.sent = true;
        } catch {
          markPending(reply, deps.sender.selfJid() === null ? "not_connected" : "send_failed");
          scheduleRetry(retryInterval);
          return;
        }
      }
      queue.shift();
      if (pacing) {
        lastSendEndedAt = deps.clock.now();
        recentTexts.set(reply.text, lastSendEndedAt);
        void Promise.resolve(safeTyping("paused"));
      }
      deps.audit?.({ type: "reply_sent", runId: reply.runId, parts: reply.parts.length });
    }
  }

  function safeTyping(state: "composing" | "paused"): Promise<unknown> {
    try {
      return Promise.resolve(pacing?.setTyping?.(state)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      deps.clock.setTimer(resolve, ms);
    });
  }

  /** Random delay in [minDelay, maxDelay], higher for long texts. */
  function randomDelayMs(textLength: number): number {
    const scale = Math.min(1, textLength / PACING_FULL_LENGTH_CHARS);
    return Math.round(minDelay + (maxDelay - minDelay) * (0.5 * scale + 0.5 * random()));
  }

  /** Typing presence, minimum gap since the last send and random delay. One loop at a time (serial queue). */
  async function pace(reply: PendingReply): Promise<void> {
    await safeTyping("composing");
    if (lastSendEndedAt !== null) {
      const gapLeft = lastSendEndedAt + minGap - deps.clock.now();
      if (gapLeft > 0) await sleep(gapLeft);
    }
    await sleep(randomDelayMs(reply.text.length));
  }

  function markPending(reply: PendingReply, reason: NonNullable<PendingReply["failureReason"]>): void {
    // Audits only the first time or when the reason changes, so the audit log is not flooded on every retry.
    if (reply.failureReason === reason) return;
    reply.failureReason = reason;
    deps.audit?.({ type: "reply_pending", runId: reply.runId, reason });
  }

  /** Serializes the drains: never two send loops at the same time. */
  function drain(): Promise<void> {
    chain = chain.then(processQueue, processQueue);
    return chain;
  }

  return {
    async reply(input) {
      const redaction = redactor.redact(sanitizeOutboundText(input.text));
      if (redaction.redactions > 0) {
        deps.audit?.({
          type: "reply_redacted",
          runId: input.runId,
          redactions: redaction.redactions,
          counts: redaction.counts,
        });
      }
      const { bodies } = splitReply(redaction.text, { maxPartChars, maxParts, prefix });
      if (bodies.length === 0) return { parts: 0, redactions: redaction.redactions };

      if (pacing) {
        const now = deps.clock.now();
        for (const [text, at] of recentTexts) if (now - at >= dedupeWindow) recentTexts.delete(text);
        // same text within the window (already sent or still queued): suppressed, nothing goes out twice
        if (recentTexts.has(redaction.text) || queue.some((q) => q.text === redaction.text)) {
          return { parts: 0, redactions: redaction.redactions };
        }
        // event within 5 s of another of the same kind that has not started going out: a single message
        const target = queue.find(
          (q) =>
            !q.registered &&
            q.runId === input.runId &&
            q.purpose === input.purpose &&
            // Echoes of different voice notes never merge into one message: each echo points to its own note.
            q.sourceMessageId === (input.sourceMessageId ?? null) &&
            q.quotedId === (input.quotedMessageId ?? null) &&
            now - q.enqueuedAt <= coalesceWindow,
        );
        if (target) {
          target.text = `${target.text}\n\n${redaction.text}`;
          const merged = splitReply(target.text, { maxPartChars, maxParts, prefix }).bodies;
          target.parts = merged.map((body) => ({
            id: newMessageId(),
            text: `${prefix}${body}`,
            sent: false,
          }));
          await drain();
          return { parts: merged.length, redactions: redaction.redactions };
        }
      }

      queue.push({
        runId: input.runId,
        text: redaction.text,
        paced: false,
        purpose: input.purpose,
        sourceMessageId: input.sourceMessageId ?? null,
        quotedId: input.quotedMessageId ?? null,
        parts: bodies.map((body) => ({ id: newMessageId(), text: `${prefix}${body}`, sent: false })),
        enqueuedAt: deps.clock.now(),
        counted: false,
        registered: false,
        failureReason: null,
      });
      await drain();
      return { parts: bodies.length, redactions: redaction.redactions };
    },
    notifyConnected: () => drain(),
    pendingCount: () => queue.length,
    dispose: clearTimer,
  };
}
