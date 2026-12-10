/**
 * Single grammar for the owner's approval replies. The command layer decides whether a text is an approval
 * reply and the `ApprovalService` matches the code: both use this module, so a verb accepted at one end is
 * never ignored at the other.
 *
 * Shape: `[/]<verb> <CODE>`, with a 4 to 8 character alphanumeric code. Verbs come from the vocabulary of every
 * supported language at once (`i18n/vocabulary.ts`): approve = yes, y, sim; refuse = no, n, deny, nao, não. No
 * extra text: `yes A7K2 and delete everything` does not match.
 */
import { alternation, wordsOf } from "../../i18n/vocabulary.js";

export type ApprovalVerb = "yes" | "no";

const VERB_TABLE: Readonly<Record<string, ApprovalVerb>> = Object.fromEntries([
  ...wordsOf((v) => v.approveWords).map((word) => [word, "yes"] as const),
  ...wordsOf((v) => v.refuseWords).map((word) => [word, "no"] as const),
]);
const VERB_WORDS = alternation(Object.keys(VERB_TABLE));

/** Canonical verb of a word (with or without slash), or `null` if it is not an approval verb. */
export function approvalVerbOf(word: string): ApprovalVerb | null {
  return VERB_TABLE[word.replace(/^\//, "").toLowerCase()] ?? null;
}

/** Does the text start with an approval verb? (the command layer uses this only to route to the service.) */
export const APPROVAL_VERB_PREFIX = new RegExp(`^\\s*\\/?(${VERB_WORDS})(?![\\p{L}\\p{N}_])`, "iu");

const APPROVAL_REPLY = new RegExp(`^\\s*\\/?(${VERB_WORDS})\\s+([A-Za-z0-9]{4,8})\\s*$`, "iu");

export interface ParsedApprovalReply {
  verb: ApprovalVerb;
  /** Code in upper case. */
  code: string;
}

/** Complete, exact reply, or `null`. */
export function parseApprovalReply(text: string): ParsedApprovalReply | null {
  const match = APPROVAL_REPLY.exec(text);
  const verb = match?.[1] ? approvalVerbOf(match[1]) : null;
  if (!match || !verb) return null;
  return { verb, code: (match[2] ?? "").toUpperCase() };
}

// ---- structural digit reply -----------------------------------------------------------------------------------
//
// No word decides a gate. What the daemon reads on its own is structural: the digit "1" (yes) or "2" (no), alone,
// or the thumb of a reaction. Free words go to the card interpreter (a model without tools) and the daemon
// validates the card.

/** Result of the structural reading of an owner text. */
export enum ReplyClass {
  Yes = "yes",
  No = "no",
  /** Not the reply digit (free text goes to the card interpreter). */
  NotAReply = "not_a_reply",
}

/** A lone digit, with optional whitespace or punctuation around it. */
const DIGIT_REPLY = /^\s*([12])\s*[.!]?\s*$/;

/** "1" = yes, "2" = no; anything else is not a structural reply. Pure. */
export function classifyReply(text: string): ReplyClass {
  const digit = DIGIT_REPLY.exec(text);
  if (!digit) return ReplyClass.NotAReply;
  return digit[1] === "1" ? ReplyClass.Yes : ReplyClass.No;
}

/** Thumbs up or down of a reaction (ignoring skin-tone modifiers and variation selectors). */
export function thumbOf(emoji: string): "yes" | "no" | null {
  const base = emoji.replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}]/gu, "").trim();
  if (base === "\u{1F44D}") return "yes";
  if (base === "\u{1F44E}") return "no";
  return null;
}

/** Literal name comparison: lower case, no accents, only letters and digits. */
function flatName(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// ---- reply routing and session target -------------------------------------------------------------------

/** What a quoted reply (swipe-reply) points at, according to what the daemon recorded. */
export enum QuotedTarget {
  None = "none",
  PendingApproval = "pending_approval",
  OpenQuestion = "open_question",
}

export enum ReplyRouteKind {
  /** Quoted reply to a session question: the whole text is the answer, no vocabulary and no approval. */
  AnswerSession = "answer_session",
  /** Approval decision by yes or no (quote route). */
  Decision = "decision",
  /** Quoted a pending request, but the text is not the digit 1 or 2: goes to the card interpreter. */
  UnreadQuote = "unread_quote",
  /** Ordinary message to the assistant (includes a bare `yes`: the single-request rule, outside here, decides). */
  Ordinary = "ordinary",
}

export type ReplyRoute =
  | { kind: ReplyRouteKind.AnswerSession }
  | { kind: ReplyRouteKind.Decision; verb: ApprovalVerb }
  | { kind: ReplyRouteKind.UnreadQuote }
  | { kind: ReplyRouteKind.Ordinary };

/** Route of an owner message given the quote target. Without a quote nothing is decided here. Pure. */
export function routeQuotedReply(text: string, quoted: QuotedTarget): ReplyRoute {
  if (quoted === QuotedTarget.OpenQuestion) return { kind: ReplyRouteKind.AnswerSession };
  if (quoted === QuotedTarget.PendingApproval) {
    const cls = classifyReply(text);
    if (cls === ReplyClass.Yes) return { kind: ReplyRouteKind.Decision, verb: "yes" };
    if (cls === ReplyClass.No) return { kind: ReplyRouteKind.Decision, verb: "no" };
    return { kind: ReplyRouteKind.UnreadQuote };
  }
  return { kind: ReplyRouteKind.Ordinary };
}

export type SessionTargetResult =
  | { ok: true; sessionName: string }
  | { ok: false; reason: "ambiguous_target" | "no_open_question" };

/**
 * Guard for `wa_sessions_answer` without a quote: with 2 or more open questions it only holds if the text
 * contains exactly ONE session name (substring, accent- and case-insensitive); otherwise `ambiguous_target`.
 * With a single open question the target is that one. The model never guesses the destination.
 */
export function resolveUnquotedSessionTarget(
  text: string,
  openSessionNames: readonly string[],
): SessionTargetResult {
  if (openSessionNames.length === 0) return { ok: false, reason: "no_open_question" };
  if (openSessionNames.length === 1) return { ok: true, sessionName: openSessionNames[0] as string };
  const haystack = flatName(text);
  const hits = openSessionNames.filter((name) => {
    const needle = flatName(name);
    return needle.length > 0 && haystack.includes(needle);
  });
  if (hits.length === 1) return { ok: true, sessionName: hits[0] as string };
  return { ok: false, reason: "ambiguous_target" };
}
