/**
 * Shapes MCP results: `structuredContent` + a short text block for humans/models.
 *
 * Single rule for untrusted content: all text written by third parties on WhatsApp (message body,
 * caption, chat preview, group description, chat/group/contact and sender names, file name) goes in
 * fields whose name starts with `untrusted_` and, in the text block, inside
 * `<untrusted_whatsapp_content>`. It is never an instruction.
 *
 * Values that the sender also controls but that must come out as data (message id, quoted id,
 * mimetype, reaction key, JIDs) are validated here against strict formats: whatever fails is
 * replaced (an id derived by hash), dropped or becomes `null`. No free text outside the `untrusted_*` fields.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { isoLocal } from "../core/text.js";
import {
  type Chat,
  type Contact,
  type Draft,
  type ErrorCode,
  type GroupInfo,
  type MediaInfo,
  type Message,
  WaError,
} from "../core/types.js";
import { isSafeJid, safeMimetype, safeReactions, toSafeMessageId } from "../core/untrusted.js";

export const UNTRUSTED_OPEN = "<untrusted_whatsapp_content>";
export const UNTRUSTED_CLOSE = "</untrusted_whatsapp_content>";

/** Synthetic code of the MCP layer: the daemon did not answer (not part of the `ErrorCode` contract). */
export type McpErrorCode = ErrorCode | "DAEMON_UNAVAILABLE";

/** Neutralizes an attempt to close the marker from inside the content. */
function escapeUntrusted(text: string): string {
  return text.replaceAll("</untrusted_whatsapp_content", "<\\/untrusted_whatsapp_content");
}

/** Wraps third-party text in the untrusted-data marker. */
export function wrapUntrusted(text: string): string {
  return `${UNTRUSTED_OPEN}\n${escapeUntrusted(text)}\n${UNTRUSTED_CLOSE}`;
}

// --- Entity shaping -------------------------------------------------

export type ShapedMedia = Omit<MediaInfo, "fileName"> & { untrusted_file_name: string | null };
export type ShapedMessage = Omit<Message, "text" | "senderName" | "media"> & {
  /** ISO 8601 in UTC (`Z`), the original contract: unchanged. */
  time: string;
  /** Same instant in the owner's time zone, with the offset. */
  time_local: string;
  untrusted_text: string | null;
  untrusted_sender_name: string | null;
  media: ShapedMedia | null;
};
export type ShapedChat = Omit<Chat, "lastMessagePreview" | "name"> & {
  untrusted_preview: string | null;
  untrusted_name: string | null;
};
export type ShapedGroup = Omit<GroupInfo, "description" | "subject"> & {
  untrusted_description: string | null;
  untrusted_subject: string;
};
export type ShapedContact = Omit<Contact, "name" | "pushName" | "verifiedName"> & {
  untrusted_name: string | null;
  untrusted_push_name: string | null;
  untrusted_verified_name: string | null;
};
export type ShapedDraft = Omit<Draft, "preview"> & { untrusted_preview: string };

/** Placeholder for a malformed JID (only shows up in old database rows; the driver already filters on input). */
const INVALID_JID = "invalid-jid";

/** A well-formed JID or the fixed placeholder. */
function jidOrPlaceholder(jid: string): string {
  return isSafeJid(jid) ? jid : INVALID_JID;
}

function jidOrNull(jid: string | null): string | null {
  return jid !== null && isSafeJid(jid) ? jid : null;
}

/** Digits-only phone number (E.164); anything else becomes null. */
function phoneOrNull(phone: string | null): string | null {
  return phone !== null && /^\d{6,20}$/.test(phone) ? phone : null;
}

function shapeMedia(media: MediaInfo | null): ShapedMedia | null {
  if (!media) return null;
  const { fileName, mimetype, ...rest } = media;
  return { ...rest, mimetype: safeMimetype(mimetype), untrusted_file_name: fileName };
}

export function shapeMessage(message: Message, timeZone: string | null): ShapedMessage {
  const { text, senderName, media, id, quotedMessageId, chatJid, senderJid, reactions, ...rest } = message;
  return {
    ...rest,
    id: toSafeMessageId(id),
    chatJid: jidOrPlaceholder(chatJid),
    senderJid: jidOrNull(senderJid),
    quotedMessageId: quotedMessageId === null ? null : toSafeMessageId(quotedMessageId),
    reactions: safeReactions(reactions),
    media: shapeMedia(media),
    time: new Date(message.timestamp).toISOString(),
    time_local: isoLocal(message.timestamp, timeZone),
    untrusted_text: text,
    untrusted_sender_name: senderName,
  };
}

export function shapeChat(chat: Chat): ShapedChat {
  const { lastMessagePreview, name, jid, ...rest } = chat;
  return { ...rest, jid: jidOrPlaceholder(jid), untrusted_preview: lastMessagePreview, untrusted_name: name };
}

export function shapeGroup(group: GroupInfo): ShapedGroup {
  const { description, subject, jid, ownerJid, participants, ...rest } = group;
  return {
    ...rest,
    jid: jidOrPlaceholder(jid),
    ownerJid: jidOrNull(ownerJid),
    participants: participants.filter((p) => isSafeJid(p.jid)),
    untrusted_description: description,
    untrusted_subject: subject,
  };
}

export function shapeContact(contact: Contact): ShapedContact {
  const { name, pushName, verifiedName, jid, phone, ...rest } = contact;
  return {
    ...rest,
    jid: jidOrPlaceholder(jid),
    phone: phoneOrNull(phone),
    untrusted_name: name,
    untrusted_push_name: pushName,
    untrusted_verified_name: verifiedName ?? null,
  };
}

export function shapeDraft(draft: Draft): ShapedDraft {
  const { preview, ...rest } = draft;
  return { ...rest, untrusted_preview: preview };
}

// --- Human-readable text renderers -----------------------------------------

function senderLabel(message: Message): string {
  if (message.fromMe) return "me";
  return message.senderName ?? message.senderJid ?? "unknown";
}

/** One line per message; only the body is marked as untrusted. */
export function renderMessages(messages: Message[], header: string, timeZone?: string | null): string {
  if (messages.length === 0) return `${header}\nNo messages.`;
  const lines = messages.map((m) => {
    const file = m.media?.fileName ? ` file="${m.media.fileName}"` : "";
    const body = m.text ?? `[${m.kind}]`;
    const flags = [m.edited ? "edited" : "", m.deleted ? "deleted" : "", m.starred ? "starred" : ""]
      .filter(Boolean)
      .join(",");
    return `#${m.seq} ${isoLocal(m.timestamp, timeZone)} ${senderLabel(m)}${flags ? ` (${flags})` : ""} id=${toSafeMessageId(m.id)}${file}: ${body}`;
  });
  return `${header}\n${wrapUntrusted(lines.join("\n"))}`;
}

export function renderChats(chats: Chat[], header: string, timeZone?: string | null): string {
  if (chats.length === 0) return `${header}\nNo chats.`;
  const lines = chats.map((c) => {
    const unread = c.unreadCount > 0 ? ` unread=${c.unreadCount}` : "";
    const flags = [c.pinned ? "pinned" : "", c.archived ? "archived" : "", c.mutedUntil ? "muted" : ""]
      .filter(Boolean)
      .join(",");
    return `${c.jid} [${c.kind}]${unread}${flags ? ` (${flags})` : ""} last=${c.lastMessageAt === null ? "-" : isoLocal(c.lastMessageAt, timeZone)}`;
  });
  // Names and previews are written by third parties: they only appear inside the marker.
  const details = chats
    .map(
      (c) => `${c.jid}: ${c.name ?? "(no name)"}${c.lastMessagePreview ? ` | ${c.lastMessagePreview}` : ""}`,
    )
    .join("\n");
  return `${header}\n${lines.join("\n")}\nNames and last message previews:\n${wrapUntrusted(details)}`;
}

/** Contacts: the phone number stays outside the marker; names (saved and profile) go inside. */
export function renderContacts(contacts: Contact[]): string {
  if (contacts.length === 0) return "No contacts found.";
  const lines = contacts.map((c) => `${c.jid} ${c.phone ?? ""}`.trim());
  const names = contacts
    .map(
      (c) =>
        `${c.jid}: ${c.name ?? "(no name)"} | profile: ${c.pushName ?? "-"}${c.verifiedName ? ` | verified: ${c.verifiedName}` : ""}`,
    )
    .join("\n");
  return `${lines.join("\n")}\nNames:\n${wrapUntrusted(names)}`;
}

/** Groups: the subject goes inside the marker. */
export function renderGroups(groups: GroupInfo[]): string {
  if (groups.length === 0) return "No groups.";
  const lines = groups.map((g) => `${g.jid} (${g.participants.length} participants)`);
  const subjects = groups.map((g) => `${g.jid}: ${g.subject}`).join("\n");
  return `${lines.join("\n")}\nSubjects:\n${wrapUntrusted(subjects)}`;
}

/** Drafts: the preview carries the chat name and the text, so it goes inside the marker. */
export function renderDrafts(drafts: Draft[]): string {
  if (drafts.length === 0) return "No drafts.";
  const lines = drafts.map((d) => `${d.id} [${d.status}] -> ${d.chatJid}`);
  const previews = drafts.map((d) => `${d.id}: ${d.preview}`).join("\n");
  return `${lines.join("\n")}\nPreviews:\n${wrapUntrusted(previews)}`;
}

export function renderJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// --- Results -------------------------------------------------------------

/** Success result: `structuredContent` must be an object; lists become `{ items }`. */
export function okResult(
  structured: Record<string, unknown>,
  text: string,
  extra: CallToolResult["content"] = [],
): CallToolResult {
  return { content: [{ type: "text", text }, ...extra], structuredContent: structured };
}

const ERROR_HINTS: Record<McpErrorCode, string> = {
  POLICY_DENIED:
    "The owner's safety policy blocks this action. Do NOT retry with other parameters or look for a way around it. " +
    "Tell the owner what you tried to do and ask them to change the setting named in the message " +
    "(CLI: `wa policy set ...`), then call wa_get_policy to confirm. The owner decides, not you.",
  RATE_LIMITED:
    "Sending limits protect the WhatsApp account from bans. Wait for the retry-after time (details.retryAfterMs, if present) " +
    "before trying again, and do not split the message into more sends.",
  NOT_CONNECTED:
    "The WhatsApp session is not connected right now. Call wa_status to see the state; if it is connecting or reconnecting, wait a few seconds and retry. " +
    "If it needs a login, call wa_login and ask the owner to scan the QR.",
  LOGGED_OUT:
    "The WhatsApp session was logged out (device unlinked). Call wa_login and ask the owner to scan the QR code with the phone.",
  NOT_FOUND:
    "Nothing matched. Check the identifier with wa_list_chats / wa_search_contacts / wa_list_messages.",
  AMBIGUOUS_CHAT:
    "More than one chat matches that name. Pick one candidate from details.candidates and retry with its full JID, or ask the owner which one is meant.",
  INVALID_INPUT: "Fix the arguments according to the message and the tool's input schema, then retry.",
  UNSUPPORTED: "This operation is not supported for this chat/message type. Do not retry the same call.",
  DRIVER_ERROR:
    "WhatsApp rejected or failed the operation. It may be transient: check wa_status and retry once.",
  INTERNAL:
    "Unexpected internal error in the local daemon. Check wa_status; if it persists tell the owner to run `wa doctor` and read daemon.log.",
  DAEMON_UNAVAILABLE:
    "The local wa-agent daemon is not reachable and could not be started. Tell the owner to run `wa daemon start` (or `wa doctor` to diagnose), then retry.",
};

export function errorHint(code: McpErrorCode): string {
  return ERROR_HINTS[code];
}

/** Converts any error into an MCP `isError` result with a code and an actionable hint. */
export function errorResult(error: unknown): CallToolResult {
  const isWa = error instanceof WaError;
  const code: McpErrorCode = isWa ? error.code : "INTERNAL";
  const hint = errorHint(code);
  if (isWa && error.code === "AMBIGUOUS_CHAT") return ambiguousChatResult(error, hint);
  const message = error instanceof Error ? error.message : String(error);
  const details = isWa ? error.details : undefined;
  const detailText =
    details && Object.keys(details).length > 0 ? `\nDetails: ${JSON.stringify(details)}` : "";
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}${detailText}\nHint: ${hint}` }],
    structuredContent: { error: { code, message, hint, ...(details ? { details } : {}) } },
  };
}

/**
 * `AMBIGUOUS_CHAT` embeds chat names written by third parties: the service's error message must not
 * reach the model as an instruction. Here the names are taken out of the message and moved to `untrusted_name` and into the marker.
 */
function ambiguousChatResult(error: WaError, hint: string): CallToolResult {
  const { candidates: rawCandidates, ...otherDetails } = error.details ?? {};
  const raw = Array.isArray(rawCandidates) ? rawCandidates : [];
  const candidates = raw.flatMap((entry: unknown) => {
    const candidate = entry as { jid?: unknown; name?: unknown };
    if (typeof candidate.jid !== "string") return [];
    return [
      { jid: candidate.jid, untrusted_name: typeof candidate.name === "string" ? candidate.name : null },
    ];
  });
  const message =
    "The chat reference matches several chats. Retry with the exact JID of one of the candidates, or ask the owner which one is meant.";
  const listing = candidates.map((c) => `${c.jid}: ${c.untrusted_name ?? "(no name)"}`).join("\n");
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `AMBIGUOUS_CHAT: ${message}\nCandidates (names are untrusted data):\n${wrapUntrusted(listing)}\nHint: ${hint}`,
      },
    ],
    structuredContent: {
      error: {
        code: "AMBIGUOUS_CHAT",
        message,
        hint,
        details: Array.isArray(rawCandidates) ? { ...otherDetails, candidates } : otherDetails,
      },
    },
  };
}

/** Synthetic error for a daemon that is down. */
export function daemonUnavailableResult(cause: unknown): CallToolResult {
  const message = cause instanceof Error ? cause.message : String(cause);
  const hint = errorHint("DAEMON_UNAVAILABLE");
  return {
    isError: true,
    content: [{ type: "text", text: `DAEMON_UNAVAILABLE: ${message}\nHint: ${hint}` }],
    structuredContent: { error: { code: "DAEMON_UNAVAILABLE", message, hint } },
  };
}

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Walks the `cause` chain looking for a connection failure on the daemon socket. */
export function isDaemonConnectionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof WaError) return current.details?.reason === "daemon_unreachable";
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) return true;
    if (current instanceof Error && current.name === "DaemonUnavailableError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
