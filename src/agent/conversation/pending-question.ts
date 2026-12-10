/**
 * Pending assistant question. If the assistant asked "Do you want me to reread the history and send a report?" and the
 * owner answers right away with "You should have read it already", a turn without this block would treat the reply as
 * a new subject. When the assistant's last reply ended with a question, was recent, and the owner said nothing in
 * between, the daemon places that question right before the owner's request, so a short reply (without "yes", as a
 * complaint, or a refusal) is read as the answer to it. There is no yes/no rule: the model decides.
 */
import { clipWithMarker } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";

/** How long after the question the owner's message is still treated as a possible answer. */
export const PENDING_QUESTION_WINDOW_MS = 15 * 60_000;
/** Maximum question length in the block: 20,000 characters (the question is clipped again beyond this). */
export const PENDING_QUESTION_CHARS = 20_000;

/**
 * The question the text ends with: the last sentence containing "?" among the last two sentences (a question in the
 * middle of a text that goes on to another subject does not count). `null` if the text does not end with a question.
 */
export function extractTrailingQuestion(text: string): string | null {
  const sentences = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter((s) => s.trim() !== "");
  const tail = sentences.slice(-2);
  for (let i = tail.length - 1; i >= 0; i--) {
    const sentence = tail[i] as string;
    if (sentence.includes("?")) return sentence.trim();
  }
  return null;
}

export function buildPendingQuestionBlock(input: { question: string; fromTaintedTurn: boolean }): string {
  const question = clipWithMarker(
    neutralize(input.question),
    PENDING_QUESTION_CHARS,
    t("agentChat.pendingQuestion.clipMarker"),
  );
  return [
    "<pending_question>",
    t("agentChat.pendingQuestion.ownerAnswerRule"),
    input.fromTaintedTurn
      ? t("agentChat.pendingQuestion.sourceTainted")
      : t("agentChat.pendingQuestion.sourceClean"),
    `question: ${question.replace(/\n/g, "\n  ")}`,
    "</pending_question>",
  ].join("\n");
}
