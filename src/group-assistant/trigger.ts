/**
 * Group assistant trigger: decides, without a model, whether a group message becomes a request. Pure function.
 *
 * The owner and the scheduled routine use the SAME account, so both appear as `fromMe` in the group. What separates
 * the owner's request from the bot's echo is (1) the daemon's outbound ledger (every message the daemon sent to the
 * group was recorded before sending, whichever actor sent it, including the routine through the `wa` MCP) and (2) the
 * 🤖 signature, which the routine and the assistant put at the start of the text. Either one wins: the bot never
 * becomes a request; what the owner typed on the phone counts.
 * A sender outside the list (`allowedSenders`) and a forwarded, edited, deleted, old or text-less message never count;
 * voice notes and audio count (the daemon transcribes them before building the request).
 */
import type { Message } from "../core/types.js";
import { type GroupAssistantConfig, senderAllowed } from "../policy/group-assistant-config.js";
import { GROUP_LIMITS, GROUP_VOICE_KINDS, type GroupIgnoreReason } from "./constants.js";

/** Timestamps in the future beyond this margin are not trustworthy (device clock). */
export const FUTURE_SKEW_MS = 60_000;

export interface GroupTriggerDeps {
  /** Does the daemon's outbound ledger have this message? */
  ledgerHas(chatJid: string, messageId: string): boolean;
  /** Signature of the bot's messages (🤖). */
  replyPrefix: string;
  now: number;
  /** Maximum age of the request; the owner's `replay` passes `Infinity` (only the recency rule changes). */
  maxAgeMs?: number;
}

export type GroupDecision =
  | { trigger: true; fromOwner: boolean }
  | { trigger: false; reason: GroupIgnoreReason };

const sameChat = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Does the text start with the bot signature (leading spaces tolerated)? */
export function hasSignature(text: string | null, prefix: string): boolean {
  const signature = prefix.trim();
  if (text === null || signature.length === 0) return false;
  return text.trimStart().startsWith(signature);
}

export function decideGroupMessage(
  message: Message,
  group: Pick<GroupAssistantConfig, "jid" | "enabled" | "allowedSenders">,
  deps: GroupTriggerDeps,
): GroupDecision {
  if (!sameChat(message.chatJid, group.jid)) return { trigger: false, reason: "not_group" };
  if (!group.enabled) return { trigger: false, reason: "group_disabled" };
  const voice = GROUP_VOICE_KINDS.includes(message.kind);
  if (message.kind !== "text" && !voice) return { trigger: false, reason: "unsupported_kind" };
  // A voice note has no text before the daemon transcribes it: empty text only blocks text messages.
  if (!voice && (message.text === null || message.text.trim() === ""))
    return { trigger: false, reason: "empty" };
  if (message.edited || message.deleted) return { trigger: false, reason: "edited_or_deleted" };
  if (message.forwarded) return { trigger: false, reason: "forwarded" };
  // Loop guard: what the daemon sent (ledger) and what carries the signature is never a request, whoever sent it.
  if (deps.ledgerHas(message.chatJid, message.id)) return { trigger: false, reason: "own_reply" };
  if (hasSignature(message.text, deps.replyPrefix)) return { trigger: false, reason: "signature_prefix" };
  if (!message.fromMe && !senderAllowed(group, message.senderJid)) {
    return { trigger: false, reason: "sender_not_allowed" };
  }
  if (message.timestamp > deps.now + FUTURE_SKEW_MS) return { trigger: false, reason: "stale" };
  if (deps.now - message.timestamp > (deps.maxAgeMs ?? GROUP_LIMITS.maxRequestAgeMs))
    return { trigger: false, reason: "stale" };
  return { trigger: true, fromOwner: message.fromMe };
}
