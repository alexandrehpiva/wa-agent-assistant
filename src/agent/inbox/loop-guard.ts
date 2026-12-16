/**
 * LoopGuard: the loop-prevention checks that apply to ANY effect of a self-chat message, including the `/pause`
 * and `yes CODE` commands. Runs before command and trigger handling.
 * Order: only `fromMe`, only the self chat, sent ledger (echo id), signature prefix, forwarded, duplicate and age.
 * The ledger wins even if the prefix was stripped.
 */
import type { IgnoreReason, InboundCandidate, OutboundLedger } from "../../core/agent-ports.js";

/** Timestamps in the future beyond this slack are not trustworthy (device clock) and are ignored. */
export const FUTURE_SKEW_MS = 60_000;

export interface LoopGuardDeps {
  /** Canonical JID of the account itself; `null` until connected (nothing passes). */
  selfJid(): string | null;
  ledger: OutboundLedger;
  replyPrefix(): string;
  maxRequestAgeMs(): number;
  /** Is there already an inbox row for (chat, id)? */
  isKnown(chatJid: string, messageId: string): boolean;
}

export class LoopGuard {
  constructor(private readonly deps: LoopGuardDeps) {}

  /** Reason to ignore, or `null` if it is an owner message, new and fresh. */
  check(c: InboundCandidate, now: number): IgnoreReason | null {
    if (c.source === "web") return this.checkWeb(c, now);
    if (!c.fromMe) return "not_from_me";
    const self = this.deps.selfJid();
    if (self === null || c.chatJid !== self) return "not_self_chat";
    if (this.deps.ledger.has(c.chatJid, c.messageId)) return "own_reply";
    if (this.hasSignature(c.text)) return "signature_prefix";
    if (c.forwarded) return "forwarded";
    if (this.deps.isKnown(c.chatJid, c.messageId)) return "duplicate";
    if (c.timestamp > now + FUTURE_SKEW_MS) return "stale";
    if (now - c.timestamp > this.deps.maxRequestAgeMs()) return "stale";
    return null;
  }

  /**
   * A request typed in the panel chat. What the checks above guard against (an echo of the assistant's own send, a
   * forwarded message, a message of another chat) cannot happen here: the daemon stored the message itself after the
   * owner's authenticated call, and no WhatsApp account takes part, so the chat works with WhatsApp disconnected.
   * Only repetition and age remain.
   */
  private checkWeb(c: InboundCandidate, now: number): IgnoreReason | null {
    if (this.deps.isKnown(c.chatJid, c.messageId)) return "duplicate";
    if (c.timestamp > now + FUTURE_SKEW_MS) return "stale";
    if (now - c.timestamp > this.deps.maxRequestAgeMs()) return "stale";
    return null;
  }

  /** The prefix is reserved: text that starts with it is never a request (tolerates leading whitespace). */
  private hasSignature(text: string | null): boolean {
    if (text === null) return false;
    const signature = this.deps.replyPrefix().trim();
    if (signature.length === 0) return false;
    return text.trimStart().startsWith(signature);
  }
}
