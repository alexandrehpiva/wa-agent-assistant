/**
 * `<quoted_message>` block: the owner replied by quoting an earlier assistant output. The quoted text enters as data,
 * marked as previous assistant output; if the run that wrote it was tainted (or unknown), the text is marked as
 * untrusted. The target session comes from what the DAEMON recorded for that output, never from the text.
 */
import { t } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";
import type { QuoteContext } from "./service.js";

/** The longest quoted text that enters the prompt whole; a longer one enters as a reference, never cut. */
export const QUOTE_TEXT_MAX_CHARS = 8_000;

/**
 * The quoted text whole, or, when it is longer than the limit, a line that says it is NOT included with its size and
 * the call that reads it. Not a piece of it: a model given a piece tends to answer from the piece and skip the lookup.
 */
function quotedText(quote: QuoteContext): string {
  const flat = neutralize(quote.text).replace(/\s+\n/g, "\n").trim();
  const size = [...flat].length;
  if (size <= QUOTE_TEXT_MAX_CHARS) return `text: ${flat.replace(/\n/g, "\n  ")}`;
  return t("agentChat.quote.textReference", {
    chars: size,
    id: quote.messageId.replace(/[^A-Za-z0-9_:.-]/g, ""),
  });
}

export function buildQuotedBlock(quote: QuoteContext): string {
  const clean = quote.runTainted === false;
  const lines = [
    "<quoted_message>",
    clean ? t("agentChat.quote.replyClean") : t("agentChat.quote.replyTainted"),
    clean ? t("agentChat.quote.sourceClean") : t("agentChat.quote.sourceTainted"),
  ];
  if (quote.targetSession) {
    lines.push(
      quote.targetName
        ? t("agentChat.quote.targetSessionNamed", {
            name: quote.targetName.replace(/[<>"]/g, " ").trim(),
            sessionId: quote.targetSession,
          })
        : t("agentChat.quote.targetSessionUnnamed", { sessionId: quote.targetSession }),
    );
  } else {
    lines.push(t("agentChat.quote.targetSessionNone"));
  }
  lines.push(quotedText(quote), "</quoted_message>");
  return lines.join("\n");
}
