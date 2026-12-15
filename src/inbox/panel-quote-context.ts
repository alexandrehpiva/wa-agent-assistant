/**
 * The text of what the owner quoted in a panel chat message, as the daemon block of a note for a session. In the panel
 * the quote is `replyTos` of the chat's own store, not a WhatsApp `quotedMessageId`, so the WhatsApp walk never sees it.
 * Same block, same wording, same redaction and the same author and trust marks as the WhatsApp path; no model.
 */
import type { ChatMessage } from "@wa-agent/contracts";
import { type PanelQuoteHop, panelQuoteHops } from "../agent/inbox/web-owner-messages.js";
import { quotedChainContextText } from "./context.js";
import type { InboxContext } from "./envelope.js";

const AUTHOR_LABEL: Readonly<Record<NonNullable<PanelQuoteHop["author"]>, string>> = {
  owner: "the owner",
  assistant: "the assistant (earlier reply)",
  session: "a work session or the daemon (a report, which may carry session or tool text)",
};

export function panelQuoteContext(
  ids: readonly string[],
  read: {
    message(id: string): ChatMessage | null;
    turnTainted(turnId: string): boolean | null;
  },
  redact: (text: string) => string,
): InboxContext | null {
  const panelIds = ids.filter((id) => read.message(id) !== null);
  if (panelIds.length === 0) return null;
  const text = quotedChainContextText(
    panelQuoteHops(panelIds, read).map((hop) => ({
      depth: hop.depth,
      available: hop.available,
      authorLabel: AUTHOR_LABEL[hop.author ?? "session"],
      trusted: hop.trusted === true,
      at: hop.at,
      text: hop.text ? redact(hop.text) : hop.text,
      kindLabel: !hop.text?.trim() && hop.hasFiles ? "file" : undefined,
    })),
  );
  return text ? { text, source: "daemon", fromTaintedRun: false } : null;
}
