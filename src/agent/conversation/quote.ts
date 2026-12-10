/**
 * `<quoted_message>` block: the owner replied by quoting an earlier assistant output. The quoted text enters as data,
 * marked as previous assistant output; if the run that wrote it was tainted (or unknown), the text is marked as
 * untrusted. The target session comes from what the DAEMON recorded for that output, never from the text.
 */
import { clipWithMarker } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";
import { QUOTED_CHARS, type QuoteContext } from "./service.js";

/** How to read the rest of a clipped quote (reading counts as third-party content and taints the run). */
export const quoteReadRest = (): string => t("agentChat.quote.readRest");

function clip(text: string, max: number): string {
  const flat = neutralize(text).replace(/\s+\n/g, "\n").trim();
  return clipWithMarker(flat, max, quoteReadRest());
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
  lines.push(`text: ${clip(quote.text, QUOTED_CHARS).replace(/\n/g, "\n  ")}`, "</quoted_message>");
  return lines.join("\n");
}
