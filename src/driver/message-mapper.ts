/**
 * Converts a Baileys v7 `WAMessage` into a core `Message` (without `seq`).
 * Pure functions: the only state is the `JidResolver` it receives (LID <-> phone mapping).
 */
import { type proto, type WAMessage, WAMessageStubType, type WAMessageUpdate } from "baileys";
import type { DriverEvent } from "../core/driver.js";
import { GROUP_SERVER } from "../core/jid.js";
import type { MediaInfo, Message, MessageKind } from "../core/types.js";
import { isSafeJid, safeMimetype, toSafeMessageId } from "../core/untrusted.js";
import type { JidResolver } from "./jid-resolver.js";

export type MappedMessage = Omit<Message, "seq">;

export interface MapContext {
  resolver: JidResolver;
  /** JID of the account itself (canonical), used as the sender of `fromMe` messages. */
  selfJid: string | null;
}

/** Protobuf `Long` without importing the lib: we only need `toNumber`. */
interface LongLike {
  toNumber(): number;
}

/** Converts `number | Long | string | null` to a number; null if not finite. */
export function toNumber(value: number | LongLike | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number(value.toNumber());
  return Number.isFinite(n) ? n : null;
}

/** WhatsApp timestamp (seconds) -> epoch ms. Returns `fallback` if absent. */
export function secondsToMillis(
  value: number | LongLike | string | null | undefined,
  fallback: number,
): number {
  const n = toNumber(value);
  return n === null || n <= 0 ? fallback : n * 1000;
}

/** Timestamp in ms (`timestampMs` of protocolMessage) -> epoch ms. */
export function millisOrFallback(
  value: number | LongLike | string | null | undefined,
  fallback: number,
): number {
  const n = toNumber(value);
  return n === null || n <= 0 ? fallback : n;
}

interface FutureProof {
  message?: proto.IMessage | null;
}

/**
 * Strips the wrappers (ephemeral, view once, document with caption, edited message...) down to the real
 * content. Limited to 5 levels to guard against loops.
 */
export function unwrapContent(content: proto.IMessage | null | undefined): proto.IMessage | undefined {
  let current = content ?? undefined;
  for (let depth = 0; depth < 5 && current; depth++) {
    const wrapper: FutureProof | null | undefined =
      current.ephemeralMessage ??
      current.viewOnceMessage ??
      current.viewOnceMessageV2 ??
      current.viewOnceMessageV2Extension ??
      current.documentWithCaptionMessage ??
      current.editedMessage ??
      current.associatedChildMessage ??
      current.groupStatusMessage ??
      current.groupStatusMessageV2;
    if (!wrapper?.message) break;
    current = wrapper.message;
  }
  return current;
}

interface Classified {
  kind: MessageKind;
  text: string | null;
  media: MediaInfo | null;
  contextInfo: proto.IContextInfo | null;
  /** true when the content is protocol/system and must not become a conversation message. */
  isProtocol: boolean;
}

function nonEmpty(value: string | null | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

function mediaInfo(
  m: {
    mimetype?: string | null;
    fileName?: string | null;
    fileLength?: number | LongLike | null;
    seconds?: number | null;
  },
  withName: boolean,
): MediaInfo {
  return {
    // The mimetype comes from the sender: it only passes if it has the `type/subtype` shape; otherwise it becomes null.
    mimetype: safeMimetype(m.mimetype),
    fileName: withName ? nonEmpty(m.fileName) : null,
    sizeBytes: toNumber(m.fileLength ?? null),
    durationSeconds: m.seconds ?? null,
    localPath: null,
  };
}

/** Quoted id, in the same safe charset as message ids; empty becomes null. */
function quotedId(raw: string | null | undefined): string | null {
  const id = nonEmpty(raw);
  return id === null ? null : toSafeMessageId(id);
}

function pollText(poll: proto.Message.IPollCreationMessage): string | null {
  const name = nonEmpty(poll.name);
  const options = (poll.options ?? []).map((o) => o.optionName).filter((o): o is string => !!o);
  if (!name && options.length === 0) return null;
  return [name ?? "", ...options.map((o) => `- ${o}`)].join("\n").trim();
}

function vcardName(vcard: string | null | undefined): string | null {
  const match = vcard?.match(/^FN[^:]*:(.+)$/m);
  return match?.[1]?.trim() || null;
}

/** Classifies the (already unwrapped) content. */
export function classifyContent(content: proto.IMessage | undefined): Classified {
  const other = (text: string | null = null, contextInfo: proto.IContextInfo | null = null): Classified => ({
    kind: "other",
    text,
    media: null,
    contextInfo,
    isProtocol: false,
  });
  if (!content) return other();

  if (content.conversation) {
    return { kind: "text", text: content.conversation, media: null, contextInfo: null, isProtocol: false };
  }
  const ext = content.extendedTextMessage;
  if (ext) {
    return {
      kind: "text",
      text: nonEmpty(ext.text),
      media: null,
      contextInfo: ext.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const image = content.imageMessage;
  if (image) {
    return {
      kind: "image",
      text: nonEmpty(image.caption),
      media: mediaInfo(image, false),
      contextInfo: image.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const video = content.videoMessage ?? content.ptvMessage;
  if (video) {
    return {
      kind: "video",
      text: nonEmpty(video.caption),
      media: mediaInfo(video, false),
      contextInfo: video.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const audio = content.audioMessage;
  if (audio) {
    return {
      kind: audio.ptt ? "voice" : "audio",
      text: null,
      media: mediaInfo(audio, false),
      contextInfo: audio.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const doc = content.documentMessage;
  if (doc) {
    return {
      kind: "document",
      text: nonEmpty(doc.caption),
      media: mediaInfo(doc, true),
      contextInfo: doc.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const sticker = content.stickerMessage;
  if (sticker) {
    return {
      kind: "sticker",
      text: null,
      media: mediaInfo(sticker, false),
      contextInfo: sticker.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const loc = content.locationMessage ?? content.liveLocationMessage;
  if (loc) {
    const text = content.locationMessage
      ? [content.locationMessage.name, content.locationMessage.address].filter((p) => !!p).join(" - ")
      : (content.liveLocationMessage?.caption ?? "");
    return {
      kind: "location",
      text: nonEmpty(text),
      media: null,
      contextInfo: loc.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const contact = content.contactMessage;
  if (contact) {
    return {
      kind: "contact",
      text: nonEmpty(contact.displayName) ?? vcardName(contact.vcard),
      media: null,
      contextInfo: contact.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const contacts = content.contactsArrayMessage;
  if (contacts) {
    const names = (contacts.contacts ?? [])
      .map((c) => nonEmpty(c.displayName) ?? vcardName(c.vcard))
      .filter((n): n is string => !!n);
    return {
      kind: "contact",
      text: names.length > 0 ? names.join(", ") : nonEmpty(contacts.displayName),
      media: null,
      contextInfo: contacts.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const poll =
    content.pollCreationMessage ??
    content.pollCreationMessageV2 ??
    content.pollCreationMessageV3 ??
    content.pollCreationMessageV5;
  if (poll) {
    return {
      kind: "poll",
      text: pollText(poll),
      media: null,
      contextInfo: poll.contextInfo ?? null,
      isProtocol: false,
    };
  }
  const reaction = content.reactionMessage;
  if (reaction || content.encReactionMessage) {
    return {
      kind: "reaction",
      text: nonEmpty(reaction?.text),
      media: null,
      contextInfo: null,
      isProtocol: true,
    };
  }
  if (content.protocolMessage || content.senderKeyDistributionMessage) {
    return { kind: "system", text: null, media: null, contextInfo: null, isProtocol: true };
  }
  const buttonReply = content.buttonsResponseMessage;
  if (buttonReply) {
    return other(nonEmpty(buttonReply.selectedDisplayText), buttonReply.contextInfo ?? null);
  }
  const listReply = content.listResponseMessage;
  if (listReply) return other(nonEmpty(listReply.title), listReply.contextInfo ?? null);
  const templateReply = content.templateButtonReplyMessage;
  if (templateReply)
    return other(nonEmpty(templateReply.selectedDisplayText), templateReply.contextInfo ?? null);
  return other();
}

/** New text of an edit, from `update.message.editedMessage` (or null if it is not an edit). */
export function extractEditedText(message: proto.IMessage | null | undefined): string | null | undefined {
  if (!message?.editedMessage) return undefined;
  const inner = unwrapContent(message.editedMessage.message);
  return classifyContent(inner).text;
}

function isGroupLike(jid: string): boolean {
  return jid.endsWith(`@${GROUP_SERVER}`) || jid.endsWith("@broadcast");
}

/** Canonical chat of a key; null if there is no `remoteJid`. */
export function canonicalChat(
  key: { remoteJid?: string | null; remoteJidAlt?: string },
  resolver: JidResolver,
): string | null {
  return key.remoteJid ? resolver.canonical(key.remoteJid, key.remoteJidAlt) : null;
}

/**
 * Maps a `WAMessage`. Returns null when there is no chat. Protocol/reaction messages are mapped
 * (kind `system`/`reaction`); the caller decides to discard them (see `isConversationMessage`).
 */
export function mapMessage(wa: WAMessage, ctx: MapContext, now: number = Date.now()): MappedMessage | null {
  const chatRaw = wa.key.remoteJid;
  const rawId = wa.key.id;
  if (!chatRaw || !rawId) return null;
  // The id is chosen by the sender: ids outside the safe charset become an id derived by hash.
  // The raw id stays in the engine originals (the protobuf key), used in calls to WhatsApp.
  const id = toSafeMessageId(rawId);
  const chatJid = ctx.resolver.canonical(chatRaw, wa.key.remoteJidAlt);
  if (!isSafeJid(chatJid)) return null;
  const fromMe = wa.key.fromMe === true;

  let senderJid: string | null;
  if (fromMe) {
    senderJid = ctx.selfJid;
  } else if (isGroupLike(chatRaw)) {
    const participant = wa.key.participant ?? wa.participant ?? null;
    senderJid = participant ? ctx.resolver.canonical(participant, wa.key.participantAlt) : null;
  } else {
    senderJid = chatJid;
  }
  if (senderJid !== null && !isSafeJid(senderJid)) senderJid = null;

  const content = unwrapContent(wa.message);
  const classified = classifyContent(content);
  // message without content but with a "stub" (group event, decryption failure): becomes system
  const isStub = !content && wa.messageStubType !== undefined && wa.messageStubType !== null;
  const kind: MessageKind = isStub ? "system" : classified.kind;
  const stubText = isStub && typeof wa.messageStubType === "number" ? stubTypeName(wa.messageStubType) : null;

  return {
    id,
    chatJid,
    senderJid,
    senderName: fromMe ? null : nonEmpty(wa.pushName),
    fromMe,
    timestamp: secondsToMillis(wa.messageTimestamp, now),
    kind,
    text: isStub ? stubText : classified.text,
    quotedMessageId: quotedId(classified.contextInfo?.stanzaId),
    // The field is `contextInfo.isForwarded` in `proto.IContextInfo` (baileys 7.0.0-rc14).
    forwarded: classified.contextInfo?.isForwarded === true,
    media: classified.media,
    starred: wa.starred === true,
    edited: wa.message?.editedMessage != null,
    deleted: false,
    reactions: {},
  };
}

const STUB_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(WAMessageStubType)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([name, value]) => [value, name]),
);

/** Symbolic stub name (e.g. `GROUP_PARTICIPANT_ADD`); carries no user content. */
function stubTypeName(stub: number): string | null {
  return STUB_NAMES.get(stub) ?? null;
}

/** true if the message must be persisted as conversation (excludes protocol and reactions). */
export function isConversationMessage(wa: WAMessage): boolean {
  const classified = classifyContent(unwrapContent(wa.message));
  return !classified.isProtocol;
}

/** Converts `messages.update` into a core patch; null when nothing relevant changed. */
export function mapMessageUpdate(
  update: WAMessageUpdate,
  resolver: JidResolver,
): Extract<DriverEvent, { type: "message_update" }> | null {
  const chatJid = canonicalChat(update.key, resolver);
  const rawId = update.key.id;
  if (!chatJid || !rawId || !isSafeJid(chatJid)) return null;
  const id = toSafeMessageId(rawId);
  const patch: Extract<DriverEvent, { type: "message_update" }>["patch"] = {};
  const changes = update.update;

  // revocation: Baileys emits message=null + stub REVOKE
  if (changes.message === null && changes.messageStubType !== undefined) {
    if (changes.messageStubType === WAMessageStubType.REVOKE) patch.deleted = true;
  }
  const editedText = extractEditedText(changes.message);
  if (editedText !== undefined) {
    patch.edited = true;
    if (editedText !== null) patch.text = editedText;
  }
  if (typeof changes.starred === "boolean") patch.starred = changes.starred;
  return Object.keys(patch).length > 0 ? { type: "message_update", chatJid, id, patch } : null;
}
