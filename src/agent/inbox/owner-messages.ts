/**
 * EARLIER owner messages that the assistant may relay to a session by id (`ownerMessageIds`).
 *
 * The model only picks the id; the daemon decides whether the message is the owner's, from structural facts in its
 * own database: it is in the owner's self chat, `fromMe`, not forwarded, outside the sent ledger (nothing the
 * assistant or the daemon sent), with an `agent_inbox` row that the trigger filter accepted as the owner's speech
 * (never `daemon_sent`, `signature_prefix` or `forwarded`) and within the notes' validity (24 h by default). The body
 * is the stored text or, for a voice note, the transcript the daemon stored in `voice_transcripts` (the corrected
 * reading when there was one, otherwise the raw one). No model text enters, so the origin remains the owner's literal
 * words, also in a tainted run (like `heldMessage`). No natural-language words are read.
 */
import type { InboxRow, InboxStatus } from "../../core/agent-ports.js";
import type { Message } from "../../core/types.js";
import { formatLocal } from "../daemon-state.js";
import { neutralize } from "../prompt.js";

/** How many owner messages the `<owner_messages>` block shows (the most recent). */
export const OWNER_MESSAGES_BLOCK_LIMIT = 8;
/** Excerpt of each message in the block: enough for the model to recognize the request, without repeating the history. */
export const OWNER_MESSAGE_EXCERPT_CHARS = 160;
/** Cap on ids in a single relay (a request is usually one or two consecutive messages). */
export const MAX_OWNER_MESSAGE_IDS = 5;
/** How many `agent_inbox` rows the block scans to find the owner's latest messages. */
export const INBOX_LOOKBACK_ROWS = 60;

/**
 * `agent_inbox` rows that are the owner's speech: the filter accepted the message as a request (it ran, failed, was
 * cancelled, interrupted, waited in the queue or a pause, or went stale at startup). `skipped_policy` only with
 * reasons that do not deny authorship (queue full, unsupported kind, size, empty); never `daemon_sent`,
 * `signature_prefix` or `forwarded`.
 */
const OWNER_STATUSES: ReadonlySet<InboxStatus> = new Set([
  "queued",
  "running",
  "done",
  "failed",
  "interrupted",
  "cancelled",
  "skipped_stale",
  "skipped_paused",
]);
const OWNER_POLICY_REASONS: ReadonlySet<string> = new Set([
  "rate_limited",
  "unsupported_kind",
  "too_large",
  "empty",
]);

export type OwnerMessageRefusal =
  | "not_found"
  | "not_owner"
  | "forwarded"
  | "sent_by_assistant"
  | "not_owner_request"
  | "too_old"
  | "no_text"
  | "no_transcript"
  /** Voice note without a transcript whose media WhatsApp no longer serves (expired). */
  | "media_unavailable";

export type OwnerMessageCheck =
  | {
      ok: true;
      id: string;
      at: number;
      kind: "typed" | "voice" | "image";
      text: string;
      /** Arrived late and was not processed yet (`skipped_stale` row); minutes of delay. */
      lateMin?: number;
    }
  | { ok: false; id: string; reason: OwnerMessageRefusal };

/** Daemon sources, injected (the module opens no database). */
export interface OwnerMessageSources {
  /** JID of the owner's self chat. */
  selfJid: string;
  now: number;
  /** Validity of a relay: the same as the inbox notes (`assistant.inbox.messageTtlHours`). */
  maxAgeMs: number;
  /** Stored self-chat message (`null` if it does not exist). */
  message(id: string): Message | null;
  /** `agent_inbox` row of the message in the self chat. */
  inboxRow(id: string): InboxRow | null;
  /** The sent ledger has this id (the assistant or the daemon sent it). */
  sentByDaemon(id: string): boolean;
  /** Text that counted for the voice note (`voice_transcripts.used_text`), or `null`. */
  voiceText(id: string): string | null;
  /** The last attempt to download the voice note found the media expired on the WhatsApp server. */
  mediaUnavailable?(id: string): boolean;
  /**
   * The text is just a lone security code (`isLoneCode` from `secrets`, injected because `agent` does not import
   * `secrets`). Covers rows stored before the `lone_code` reason existed.
   */
  isLoneCode?(text: string): boolean;
}

/** `agent_inbox` row accepted as the owner's speech (exported for transcript recovery). */
export function isOwnerRow(row: InboxRow): boolean {
  if (row.source !== "phone") return false;
  // A lone security code is never relayable owner speech, nor does it appear in the turn's block.
  if (row.reason === "lone_code") return false;
  if (OWNER_STATUSES.has(row.status)) return true;
  return row.status === "skipped_policy" && row.reason !== null && OWNER_POLICY_REASONS.has(row.reason);
}

/** Checks ONE message by structural facts and returns the text that counts for it. */
export function checkOwnerMessage(id: string, src: OwnerMessageSources): OwnerMessageCheck {
  const message = src.message(id);
  if (!message || message.deleted) return { ok: false, id, reason: "not_found" };
  if (message.chatJid !== src.selfJid || !message.fromMe) return { ok: false, id, reason: "not_owner" };
  if (message.forwarded) return { ok: false, id, reason: "forwarded" };
  // Output of the assistant or the daemon (reply, echo, notice): never becomes owner speech, even if the id is passed.
  if (src.sentByDaemon(id)) return { ok: false, id, reason: "sent_by_assistant" };
  const row = src.inboxRow(id);
  if (!row || !isOwnerRow(row)) return { ok: false, id, reason: "not_owner_request" };
  if (src.now - message.timestamp > src.maxAgeMs) return { ok: false, id, reason: "too_old" };
  const late =
    row.status === "skipped_stale"
      ? { lateMin: Math.max(1, Math.round((row.receivedAt - message.timestamp) / 60_000)) }
      : {};
  const typed = (message.text ?? "").trim();
  // Also old rows (stored before the `lone_code` reason): the shape of the text decides, without reading words.
  if (src.isLoneCode?.(typed) === true) return { ok: false, id, reason: "not_owner_request" };
  if (typed !== "") return { ok: true, id, at: message.timestamp, kind: "typed", text: typed, ...late };
  if (message.kind === "voice" || message.kind === "audio") {
    const spoken = (src.voiceText(id) ?? "").trim();
    if (spoken === "")
      return { ok: false, id, reason: src.mediaUnavailable?.(id) ? "media_unavailable" : "no_transcript" };
    return { ok: true, id, at: message.timestamp, kind: "voice", text: spoken, ...late };
  }
  // An image without a caption counts as an attachment (the daemon copies the media); the body comes from the other messages.
  if (message.kind === "image")
    return { ok: true, id, at: message.timestamp, kind: "image", text: "", ...late };
  return { ok: false, id, reason: "no_text" };
}

/**
 * Before refusing for lack of a transcript, the daemon transcribes on the spot each requested owner voice note that
 * has no text yet (`ensure` stores the result, or marks the media as unavailable). After that, `ownerRelayBody`
 * re-reads the database and the id becomes valid. `ensure` must never throw; if it does, the id stays refused.
 */
export async function fillOwnerVoiceGaps(
  ids: readonly string[],
  src: OwnerMessageSources,
  ensure: (id: string) => Promise<unknown>,
): Promise<number> {
  let tried = 0;
  for (const id of new Set(ids.map((i) => i.trim()).filter((i) => i !== ""))) {
    const check = checkOwnerMessage(id, src);
    if (check.ok || check.reason !== "no_transcript") continue;
    tried += 1;
    try {
      await ensure(id);
    } catch {
      // The `no_transcript` refusal still applies to this id.
    }
  }
  return tried;
}

export type OwnerRelayBody =
  | { ok: true; body: string; messages: Extract<OwnerMessageCheck, { ok: true }>[] }
  | { ok: false; refusals: Extract<OwnerMessageCheck, { ok: false }>[] };

/**
 * Relay body: the messages in send order, separated by a blank line. ONE refused message is enough for nothing to go
 * out (the request is relayed whole or not at all; the model sees the reason for each id).
 */
export function ownerRelayBody(ids: readonly string[], src: OwnerMessageSources): OwnerRelayBody {
  const unique = [...new Set(ids.map((id) => id.trim()).filter((id) => id !== ""))];
  if (unique.length === 0) return { ok: false, refusals: [{ ok: false, id: "", reason: "not_found" }] };
  const checks = unique.map((id) => checkOwnerMessage(id, src));
  const refusals = checks.filter((c): c is Extract<OwnerMessageCheck, { ok: false }> => !c.ok);
  if (refusals.length > 0) return { ok: false, refusals };
  const messages = (checks as Extract<OwnerMessageCheck, { ok: true }>[]).sort((a, b) => a.at - b.at);
  const body = messages
    .map((m) => m.text)
    .filter((t) => t !== "")
    .join("\n\n");
  // Images with none of the owner's words do not make a note (the body is always the owner's speech).
  if (body === "")
    return {
      ok: false,
      refusals: messages.map((m) => ({ ok: false as const, id: m.id, reason: "no_text" as const })),
    };
  return { ok: true, body, messages };
}

/** The owner's latest messages that can be relayed, oldest first. */
export function recentOwnerMessages(
  rows: readonly InboxRow[],
  src: OwnerMessageSources,
  limit = OWNER_MESSAGES_BLOCK_LIMIT,
): Extract<OwnerMessageCheck, { ok: true }>[] {
  const found: Extract<OwnerMessageCheck, { ok: true }>[] = [];
  for (const row of rows) {
    if (row.chatJid !== src.selfJid || !isOwnerRow(row)) continue;
    const check = checkOwnerMessage(row.messageId, src);
    if (check.ok) found.push(check);
    if (found.length >= limit) break;
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Owner voice note that has no text yet (failed and could not be transcribed now, or expired). */
export interface OwnerVoiceGap {
  id: string;
  at: number;
  reason: "no_transcript" | "media_unavailable";
}

/** Recent owner voice notes without a transcript, oldest first (so the block does not hide them). */
export function recentOwnerVoiceGaps(
  rows: readonly InboxRow[],
  src: OwnerMessageSources,
  limit = OWNER_MESSAGES_BLOCK_LIMIT,
): OwnerVoiceGap[] {
  const found: OwnerVoiceGap[] = [];
  for (const row of rows) {
    if (row.chatJid !== src.selfJid || !isOwnerRow(row)) continue;
    const check = checkOwnerMessage(row.messageId, src);
    if (check.ok || (check.reason !== "no_transcript" && check.reason !== "media_unavailable")) continue;
    found.push({
      id: row.messageId,
      at: src.message(row.messageId)?.timestamp ?? row.msgTimestamp,
      reason: check.reason,
    });
    if (found.length >= limit) break;
  }
  return found.sort((a, b) => a.at - b.at);
}

function excerpt(text: string): string {
  const flat = neutralize(text).replace(/\s+/g, " ").replace(/"/g, "'").trim();
  const chars = [...flat];
  return chars.length > OWNER_MESSAGE_EXCERPT_CHARS
    ? `${chars.slice(0, OWNER_MESSAGE_EXCERPT_CHARS - 3).join("")}...`
    : flat;
}

/** Id in the block: only WhatsApp message id characters (no markup from outside). */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_:.-]/g, "");
}

/**
 * `<owner_messages>` block of the turn: the owner's recent messages with the id of each, so the model can relay the
 * right one without asking (without ids, a short follow-up could turn into a permission request because the model
 * only saw the text). The owner's own text, neutralized; `null` when there is none.
 */
export function buildOwnerMessagesBlock(
  messages: readonly Extract<OwnerMessageCheck, { ok: true }>[],
  now: number,
  currentIds: readonly string[] = [],
  gaps: readonly OwnerVoiceGap[] = [],
): string | null {
  if (messages.length === 0 && gaps.length === 0) return null;
  const current = new Set(currentIds);
  // A voice note without text appears with its id and what to do, and never disappears (the model once guessed the content).
  const gapLines = gaps.map((g) =>
    g.reason === "media_unavailable"
      ? `- id ${safeId(g.id)} at ${formatLocal(g.at, now)}, voice note: NOT AVAILABLE ANY MORE (WhatsApp no longer serves this audio, so nobody can hear it); if it matters, tell the owner that this audio is no longer available and never guess what it said`
      : `- id ${safeId(g.id)} at ${formatLocal(g.at, now)}, voice note: no transcript yet; read it with wa_read_message (messageId ${safeId(g.id)}) before using or relaying it, never guess what it said`,
  );
  return [
    "<owner_messages>",
    "The owner's own recent messages in this chat (oldest first), read by the daemon from its database; a voice note shows the daemon's transcript. To pass any of them on to a session exactly as he wrote or spoke it, call wa_sessions_inbox_send with that session and ownerMessageIds: [the id] (several ids in order for a request split over messages). The daemon checks each id itself and delivers the stored text, so this works in any turn, also one that read third-party content.",
    ...messages.map(
      (m) =>
        `- id ${safeId(m.id)} at ${formatLocal(m.at, now)}, ${m.kind === "voice" ? "voice note" : "typed"}${current.has(m.id) ? " (this turn)" : ""}${m.lateMin !== undefined ? ` (NOT PROCESSED: it arrived ${m.lateMin} min late while the assistant was offline, so nothing was done with it yet)` : ""}: "${excerpt(m.text)}"`,
    ),
    ...gapLines,
    "</owner_messages>",
  ].join("\n");
}
