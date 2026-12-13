/**
 * What a request typed in the panel chat adds to the turn prompt, built by the daemon from the structure of the request:
 * the message the owner quoted, the subject open on the screen and the pending items he pointed at. Nothing here reads
 * words to find out what the owner means; the model does that. Text a person wrote reaches the prompt neutralized, inside
 * a labeled block, and what someone other than the owner wrote is marked as data.
 */
import type { ChatPendingRef, QuotedText } from "@wa-agent/contracts";
import { clipWithMarker } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import { QUOTED_CHARS } from "../conversation/service.js";
import { neutralize } from "../prompt.js";

/** How long a file name or a pending title may be in the prompt. */
const LABEL_CHARS = 160;

/** One line, neutralized, cut at `max` characters. */
function oneLine(text: string, max: number): string {
  const chars = [...neutralize(text).replace(/\s+/g, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 3).join("")}...`;
}

/**
 * The `<quoted_message>` block for a message of the panel chat. An assistant message carries the trust mark of the turn
 * that wrote it (`tainted`: that turn read third-party text); an owner message enters as the owner's own text. A quoted
 * file carries its name and id so the assistant can open it again.
 */
export function buildQuotedTextBlock(quoted: QuotedText): string {
  const fromOwner = quoted.role === "owner";
  const intro = fromOwner
    ? t("agentRuntime.webTurn.quote.ownerReply")
    : quoted.tainted
      ? t("agentChat.quote.replyTainted")
      : t("agentChat.quote.replyClean");
  const source = fromOwner
    ? t("agentRuntime.webTurn.quote.sourceOwner")
    : t("agentRuntime.webTurn.quote.sourceAssistant");
  const flat = neutralize(quoted.text).replace(/\s+\n/g, "\n").trim();
  const lines = [
    "<quoted_message>",
    intro,
    source,
    `text: ${clipWithMarker(flat, QUOTED_CHARS, t("agentRuntime.webTurn.quote.readRest")).replace(/\n/g, "\n  ")}`,
  ];
  if (quoted.files.length > 0) {
    const list = quoted.files.map((file) => `${oneLine(file.name, LABEL_CHARS)} (${file.id})`).join("; ");
    lines.push(t("agentRuntime.webTurn.quote.files", { list }));
  }
  lines.push("</quoted_message>");
  return lines.join("\n");
}

/**
 * What the pipeline needs to run a request of the panel chat as a turn, beyond the candidate: the id its events carry,
 * the quoted message already read from the chat history, the subject open on the screen and the pending items pointed at.
 */
export interface WebTurnInput {
  turnId: string;
  subjectId: string | null;
  quoted: QuotedText | null;
  pendingRefs: readonly ChatPendingRef[];
}

export interface WebContext {
  /** The subject open on the screen, or `null`. */
  subjectId: string | null;
  pendingRefs: readonly ChatPendingRef[];
}

export interface WebContextBlocks {
  /** `<screen_subject>` and `<referenced_pending>`, in this order; `null` when the request carries neither. */
  text: string | null;
  /** A pending title was not written by the owner (or the sender did not say): the turn saw unverified text. */
  includesUnverified: boolean;
}

/**
 * The context the panel sent with the request. The ids are structural. A pending item whose title is not marked verified
 * enters as data of third parties and marks the turn the way an unverified memory does, so the turn records no directive.
 */
export function buildWebContextBlocks(context: WebContext): WebContextBlocks {
  const parts: string[] = [];
  if (context.subjectId !== null) {
    parts.push(
      [
        "<screen_subject>",
        t("agentRuntime.webTurn.context.subjectRule"),
        t("agentRuntime.webTurn.context.subjectLine", { id: neutralize(context.subjectId) }),
        "</screen_subject>",
      ].join("\n"),
    );
  }
  let includesUnverified = false;
  if (context.pendingRefs.length > 0) {
    const lines = context.pendingRefs.map((ref) => {
      const verified = ref.titleVerified === true;
      if (!verified) includesUnverified = true;
      const params = { id: neutralize(ref.eventId), title: oneLine(ref.title, LABEL_CHARS) };
      return verified
        ? t("agentRuntime.webTurn.context.pendingVerified", params)
        : t("agentRuntime.webTurn.context.pendingUnverified", params);
    });
    parts.push(
      [
        "<referenced_pending>",
        t("agentRuntime.webTurn.context.pendingRule"),
        ...lines,
        "</referenced_pending>",
      ].join("\n"),
    );
  }
  return { text: parts.length > 0 ? parts.join("\n\n") : null, includesUnverified };
}
