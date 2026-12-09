/**
 * Serialization of the original Baileys message (protobuf `WebMessageInfo`) for persistence.
 * Plain text stores only the key (+ minimal metadata): the content is already in the store and the key is enough
 * to react/delete/mark as read. Everything else (media, location, contact, poll...) stores the whole message,
 * because `downloadMedia`, `forward` and quoting depend on the original protobuf (mediaKey, directPath, etc.).
 */
import { proto, type WAMessage } from "baileys";
import { unwrapContent } from "./message-mapper.js";

/** Fields of `proto.IMessage` that carry no content of their own (may appear next to text). */
const NON_CONTENT_FIELDS = new Set([
  "conversation",
  "extendedTextMessage",
  "messageContextInfo",
  "senderKeyDistributionMessage",
]);

/** True if the message is text only (conversation/extendedTextMessage), with nothing that depends on the protobuf. */
export function isTextOnly(wa: WAMessage): boolean {
  const content = unwrapContent(wa.message);
  if (!content) return true;
  return Object.entries(content).every(([field, value]) => value == null || NON_CONTENT_FIELDS.has(field));
}

/** Minimal version: key, timestamp, participant and display name; no content. */
function minimal(wa: WAMessage): proto.IWebMessageInfo {
  return {
    key: wa.key,
    messageTimestamp: wa.messageTimestamp,
    participant: wa.participant,
    pushName: wa.pushName,
  };
}

export function encodeRaw(wa: WAMessage): Uint8Array {
  const info: proto.IWebMessageInfo = isTextOnly(wa) ? minimal(wa) : wa;
  return proto.WebMessageInfo.encode(info).finish();
}

/** Decodes what `encodeRaw` stored. A text message comes back without `message` (key only). */
export function decodeRaw(bytes: Uint8Array): WAMessage {
  return proto.WebMessageInfo.decode(bytes) as WAMessage;
}
