/**
 * Context of an owner's message to a session: a field separate from the owner's text, signed together in the envelope
 * and shown by the hook in a block of its own. Two sources, always labeled: the assistant's MODEL (the subject, written
 * from the recent conversation; marked when the run read third-party content) and the DAEMON (a record of its own, on
 * the routes without a model: the session question the owner answered, the message the owner quoted). No word list
 * decides anything here: the daemon only attaches facts it already has.
 */
import { clipWithMarker, isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import { type InboxContext, MAX_CONTEXT_CHARS } from "./envelope.js";

function daemonCutNote(): string {
  return t("inboxUnlock.context.daemonCut");
}

/** Context written by the model; empty becomes `null`. The cap comes from the tool schema and the spool writer. */
export function modelContext(text: string | undefined, runTainted: boolean): InboxContext | null {
  const trimmed = text?.trim() ?? "";
  if (trimmed === "") return null;
  return { text: trimmed, source: "model", fromTaintedRun: runTainted };
}

function excerptWithin(prefix: string, text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const room = MAX_CONTEXT_CHARS - [...prefix].length - 2;
  return `${prefix}"${clipWithMarker(flat, Math.max(80, room), daemonCutNote())}"`;
}

function clipToMax(text: string): string {
  const chars = [...text];
  return chars.length <= MAX_CONTEXT_CHARS ? text : chars.slice(0, MAX_CONTEXT_CHARS).join("");
}

/**
 * The owner replied (quoting, without a model) to a question the session itself sent them: the context is that
 * question, with the local time. The session's own text going back to it, already redacted by the notice ingest.
 */
export function questionContext(questionText: string, askedAt: number): InboxContext | null {
  if (questionText.trim() === "") return null;
  const hhmm = isoLocal(askedAt).slice(11, 16);
  const prefix = t("inboxUnlock.context.answeringQuestion", { time: hhmm });
  return { text: clipToMax(excerptWithin(prefix, questionText)), source: "daemon", fromTaintedRun: false };
}

/**
 * The last notice the TARGET session sent the owner in the past hour, attached by the daemon without a model to the
 * message for it. `text` already comes redacted by the caller; `kindLabel` is the human-readable kind.
 */
export function noticeContext(text: string, receivedAt: number, kindLabel: string): InboxContext | null {
  if (text.trim() === "") return null;
  const hhmm = isoLocal(receivedAt).slice(11, 16);
  const prefix = t("inboxUnlock.context.lastNotice", { time: hhmm, kind: kindLabel });
  return { text: clipToMax(excerptWithin(prefix, text)), source: "daemon", fromTaintedRun: false };
}

/**
 * The assistant's own last message to the owner, which ended with a question the owner has not answered yet: attached by
 * the daemon (no model, no word list) when it relays the owner's next message to a session, so a short reply ("a",
 * "yes", "option 3") reaches the session with the question and the options it answers. The daemon does not decide that
 * the message IS an answer: it states the fact (the assistant asked this just before) and the session judges. A reply
 * of a turn that read third-party content stays marked as data. `text` already comes redacted by the caller.
 */
export function assistantQuestionContext(
  text: string,
  askedAt: number,
  fromTaintedTurn: boolean,
): InboxContext | null {
  const body = text.trim();
  if (body === "") return null;
  const hhmm = isoLocal(askedAt).slice(11, 16);
  const prefix = t("inboxUnlock.context.assistantQuestion", { time: hhmm });
  const suffix = fromTaintedTurn ? ` ${t("inboxUnlock.context.assistantQuestionTainted")}` : "";
  const room = MAX_CONTEXT_CHARS - [...prefix].length - [...suffix].length - 4;
  const clipped = clipWithMarker(body, Math.max(80, room), daemonCutNote());
  return { text: clipToMax(`${prefix}"${clipped}"${suffix}`), source: "daemon", fromTaintedRun: false };
}

/** The owner replied quoting a message received from the assistant (route without a model, with the assistant idle). */
export function quoteContext(quotedText: string | null | undefined): InboxContext | null {
  if (typeof quotedText !== "string" || quotedText.trim() === "") return null;
  const prefix = t("inboxUnlock.context.quotedAssistant");
  return { text: clipToMax(excerptWithin(prefix, quotedText)), source: "daemon", fromTaintedRun: false };
}

/**
 * The owner picked, on a session-choice card, the fixed option "send to the maintenance session to investigate". Their
 * message goes as it is and this daemon block describes the problem: what failed and the card that was offered.
 */
export function investigationContext(problem: string, offered: readonly string[]): InboxContext {
  const lead = t("inboxUnlock.context.investigationLead");
  const cards =
    offered.length > 0 ? ` ${t("inboxUnlock.context.cardsOffered", { cards: offered.join("; ") })}` : "";
  const tail = ` ${t("inboxUnlock.context.investigationTail")}`;
  return {
    text: clipToMax(`${lead}${problem.trim()}.${cards}${tail}`),
    source: "daemon",
    fromTaintedRun: false,
  };
}

/** One link of the quote chain, as the daemon read it from its own database (no model). */
export interface QuotedHopForSession {
  depth: number;
  available: boolean;
  /** Who wrote it, in words: "the owner", "the assistant", "a daemon notice", "someone else". */
  authorLabel: string;
  trusted: boolean;
  at?: number | undefined;
  /** Text of the link (message, caption or audio transcript). */
  text?: string | null | undefined;
  fromTranscript?: boolean | undefined;
  /** Kind without text (image, document), spelled out. */
  kindLabel?: string | undefined;
}

/**
 * The full text of the messages the owner quoted, from the daemon and without a model, with audio transcripts. A link
 * from someone else, from a notice, or from a reply of a turn that read third-party content is marked as data. Capped at
 * `MAX_CONTEXT_CHARS`, with a cut marker.
 */
export function quotedChainContextText(hops: readonly QuotedHopForSession[]): string | null {
  const lines: string[] = [];
  for (const hop of hops) {
    const order =
      hop.depth === 1
        ? t("inboxUnlock.context.quotedFirst")
        : t("inboxUnlock.context.quotedDeeper", { depth: hop.depth });
    if (!hop.available) {
      lines.push(t("inboxUnlock.context.notStored", { order }));
      continue;
    }
    const when =
      hop.at !== undefined
        ? t("inboxUnlock.context.when", {
            time: isoLocal(hop.at).slice(11, 16),
            day: isoLocal(hop.at).slice(8, 10),
            month: isoLocal(hop.at).slice(5, 7),
          })
        : "";
    const how = hop.fromTranscript ? t("inboxUnlock.context.transcribedAudio") : "";
    const trust = hop.trusted ? "" : t("inboxUnlock.context.untrusted");
    const text = (hop.text ?? "").trim();
    const content =
      text !== "" ? `"${text}"` : `[${hop.kindLabel ?? t("inboxUnlock.context.messageWithoutText")}]`;
    lines.push(
      t("inboxUnlock.context.quotedLine", {
        order,
        author: hop.authorLabel,
        when,
        how,
        trust,
        content,
      }),
    );
  }
  if (lines.length === 0) return null;
  const full = t("inboxUnlock.context.quoteIntro", { lines: lines.join("\n\n") });
  return clipWithMarker(full, MAX_CONTEXT_CHARS, quoteCutNote());
}

function quoteCutNote(): string {
  return t("inboxUnlock.context.quoteCut");
}

/** Two daemon facts in the same block (a note carries one block per source): the quote first. */
export function mergeDaemonContexts(
  first: InboxContext | null | undefined,
  second: InboxContext | null | undefined,
): InboxContext | null {
  if (!first) return second ?? null;
  if (!second) return first;
  const joined = `${first.text}\n\n${second.text}`;
  return {
    text: clipWithMarker(joined, MAX_CONTEXT_CHARS, daemonCutNote()),
    source: "daemon",
    fromTaintedRun: first.fromTaintedRun || second.fromTaintedRun,
  };
}
