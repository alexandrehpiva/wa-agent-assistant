/** Converts a persisted message (or a `WaService` event) into a trigger candidate. */
import type { InboundCandidate, TriggerSource } from "../../core/agent-ports.js";
import type { Message } from "../../core/types.js";

/** `receivedAt` is the instant the daemon received the message (event) or the scan read it. */
export function candidateFromMessage(
  message: Message,
  source: TriggerSource,
  receivedAt: number,
): InboundCandidate {
  return {
    messageId: message.id,
    chatJid: message.chatJid,
    seq: message.seq,
    timestamp: message.timestamp,
    receivedAt,
    fromMe: message.fromMe,
    kind: message.kind,
    text: message.text,
    forwarded: message.forwarded,
    quotedMessageId: message.quotedMessageId,
    media: message.media,
    source,
    conversationId: source === "web" ? "web" : "whatsapp",
  };
}
