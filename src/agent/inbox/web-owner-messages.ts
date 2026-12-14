/**
 * The owner's messages typed in the panel chat, as the box relay checks them (`owner-messages.ts`).
 *
 * The chat of the panel keeps its messages in `channel_messages`, not in the WhatsApp store. A message counts as the
 * owner's speech only by structural facts of the daemon's own databases (nothing comes from the model): the chat
 * stored it with the `owner` role (the panel only stores that role for the signed-in owner's request), it has no
 * attachment and no pending item (a recording or a file is not typed text), and the pipeline admitted it as a request
 * (`agent_inbox` row of the `web` conversation, never a skipped command or lone code).
 */
import type { ChatMessage } from "@wa-agent/contracts";
import type { InboxRow, InboxStatus } from "../../core/agent-ports.js";
import type { Message } from "../../core/types.js";

/** The `agent_inbox` conversation of the panel chat (`chat_jid` of its rows). */
export const WEB_INBOX_CHAT = "web";

const OWNER_WEB_STATUSES: ReadonlySet<InboxStatus> = new Set([
  "queued",
  "running",
  "done",
  "failed",
  "interrupted",
  "cancelled",
  "skipped_stale",
  "skipped_paused",
]);

/** `agent_inbox` row of a panel chat request the pipeline admitted as the owner's request. */
export function isOwnerWebRow(row: InboxRow): boolean {
  return row.source === "web" && row.chatJid === WEB_INBOX_CHAT && OWNER_WEB_STATUSES.has(row.status);
}

/**
 * The stored panel message as an own-chat `Message` (the shape the relay already verifies), or `null` when it is not
 * typed owner text: another role, an attachment or a pending item, an empty text.
 */
export function webOwnerMessageAsOwn(
  chat: ChatMessage | null,
  row: InboxRow | null,
  selfJid: string,
): Message | null {
  if (chat?.role !== "owner") return null;
  if (chat.attachments.length > 0 || chat.pendingRefs.length > 0) return null;
  if (chat.text.trim() === "") return null;
  if (!row || row.messageId !== chat.id || !isOwnerWebRow(row)) return null;
  return {
    id: chat.id,
    chatJid: selfJid,
    senderJid: null,
    senderName: null,
    fromMe: true,
    timestamp: chat.at,
    kind: "text",
    text: chat.text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq: chat.seq,
  };
}
