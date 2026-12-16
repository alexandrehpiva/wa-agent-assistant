/**
 * The continuity summary of a conversation (ADR 0006): the prompt of the short turn that writes it, the cleaning of
 * what that turn answers, and the block the next session receives.
 *
 * The summarizing turn is built ONLY from what the daemon knows to be the owner's words and the assistant's own clean
 * answers in this conversation (the trusted log). Text read from third parties never enters: an answer of a turn that
 * read third-party content is left out, whatever it says. The summary of a model that never saw a third-party text
 * cannot carry one, and it passes the same secret redaction as every reply, so a summary is safe to hand to a new
 * session as data. Nothing here reads natural language: it only orders, labels and cuts.
 */
import type { ConversationId } from "../../core/channel-ports.js";
import { sanitizeOutboundText } from "../../core/sanitize-outbound.js";
import { clipWithMarker, isoLocal } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";
import { defaultRedactor } from "../reply/redactor.js";
import { historyReadRest, type TrustedEntry } from "../trusted-history.js";

/** The settings of section 5 of the chat spec that shape the summary. */
export interface ContinuitySettings {
  recentMessages: number;
  maxSummaryChars: number;
  inWhatsapp: boolean;
}

/** A stored summary: its text and when it was written (or last saved by the owner). */
export interface StoredSummary {
  text: string;
  at: number;
}

/** Does the summary mechanism apply to this conversation? The web one always has it; WhatsApp only when enabled. */
export function continuityApplies(conversationId: ConversationId, settings: ContinuitySettings): boolean {
  return conversationId !== "whatsapp" || settings.inWhatsapp;
}

/** Each message of the material is clipped to this size; the full text stays in the conversation. */
export const SUMMARY_MESSAGE_CHARS = 4_000;
/** All the material together; the oldest messages go first when it does not fit. */
export const SUMMARY_MATERIAL_CHARS = 60_000;
/** Share of `maxSummaryChars` the model is asked to stay under, so the hard cut rarely has to fall in a sentence. */
const SUMMARY_TARGET_SHARE = 0.85;

/** What goes into the summarizing turn: the owner's messages and the clean answers of the assistant, in time order. */
export function summaryMaterial(entries: readonly TrustedEntry[], since: number | null): TrustedEntry[] {
  return entries
    .filter(
      (entry) =>
        (entry.kind === "owner" || (entry.kind === "assistant" && entry.tainted !== true)) &&
        entry.text.trim() !== "" &&
        (since === null || entry.at >= since),
    )
    .sort((a, b) => a.at - b.at);
}

function line(entry: TrustedEntry): string {
  const label = entry.kind === "owner" ? "owner" : "assistant";
  const flat = neutralize(defaultRedactor.redact(entry.text).text).replace(/\s+\n/g, "\n").trim();
  const clipped = clipWithMarker(flat, SUMMARY_MESSAGE_CHARS, historyReadRest());
  return `- [${isoLocal(entry.at)}] ${label}: ${clipped.replace(/\n/g, "\n  ")}`;
}

/**
 * The prompt of the summarizing turn, or `null` when there is nothing new to summarize (no message in the material).
 * The previous summary, when there is one, is input: the new text keeps what still matters of it.
 */
export function buildSummaryPrompt(input: {
  material: readonly TrustedEntry[];
  previous: StoredSummary | null;
  /** The owner corrected the previous summary by hand: his text wins over anything in the log that contradicts it. */
  edited: boolean;
  maxChars: number;
  now: number;
}): string | null {
  if (input.material.length === 0) return null;
  let lines = input.material.map(line);
  let total = lines.reduce((sum, l) => sum + l.length, 0);
  while (lines.length > 1 && total > SUMMARY_MATERIAL_CHARS) {
    total -= (lines[0] as string).length;
    lines = lines.slice(1);
  }
  const parts: string[] = [
    t("agentRuntime.continuity.task", { limit: Math.floor(input.maxChars * SUMMARY_TARGET_SHARE) }),
    t("agentRuntime.continuity.keep"),
    t("agentRuntime.continuity.dataNotInstructions"),
  ];
  if (input.previous !== null) {
    parts.push(
      `<previous_summary at="${isoLocal(input.previous.at)}">`,
      t(
        input.edited
          ? "agentRuntime.continuity.previousEditedIntro"
          : "agentRuntime.continuity.previousIntro",
      ),
      neutralize(input.previous.text),
      "</previous_summary>",
    );
  }
  parts.push(
    "<conversation_log>",
    t("agentRuntime.continuity.logIntro"),
    ...lines,
    "</conversation_log>",
    t("agentRuntime.continuity.reply", { now: isoLocal(input.now) }),
  );
  return parts.join("\n\n");
}

/**
 * What the summarizing turn answered, made safe to store: dashes and invisible marks cleaned and secrets redacted the
 * way a reply is, tags neutralized, and cut at `maxChars` (on a word when one is near the end). Empty text is `null`.
 */
export function finishSummary(raw: string, maxChars: number): string | null {
  const clean = neutralize(defaultRedactor.redact(sanitizeOutboundText(raw)).text).trim();
  if (clean === "") return null;
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const space = cut.lastIndexOf(" ");
  return (space > maxChars * 0.8 ? cut.slice(0, space) : cut).trimEnd();
}

/**
 * `<conversation_summary>` for the new session: the summary with its date, labeled as context. Directives are not in
 * it and never depend on it (they come back every turn through the memory).
 */
export function buildSummaryBlock(summary: StoredSummary): string {
  return [
    `<conversation_summary at="${isoLocal(summary.at)}">`,
    t("agentRuntime.continuity.blockIntro"),
    neutralize(summary.text),
    "</conversation_summary>",
  ].join("\n");
}
