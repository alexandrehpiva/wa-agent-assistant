/**
 * Texts for forwarding a Teams work request to a session. Everything here is FIXED daemon text; whatever comes from
 * third parties (the messages, the author) and the summary a model wrote from them only enter the context blocks,
 * sanitized by character code, as a JSON string and marked as data. Never in the note body, never as an instruction.
 */
import { clipWithMarker } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import { safe, shellQuote, thirdPartyText } from "../text.js";
import type { WatchJob, WatchTarget } from "../types.js";
import type { TeamsMessageView } from "./contract.js";
import { MAX_TASK_CHARS } from "./forward-classify.js";

/**
 * Cap of each forwarding context block. The envelope accepts more, but third-party text stays small; the session
 * reads the whole chat, read-only, with the command in the body.
 */
export const FORWARD_CONTEXT_MAX_CHARS = 600;
const MAX_MESSAGES = 5;
const MAX_AUTHOR_CHARS = 60;
/** Each message fits whole up to the block cap: the block does the cutting, with a visible marker. */
const MAX_MESSAGE_CHARS = FORWARD_CONTEXT_MAX_CHARS;

/** Block sources (the same names as the inbox envelope), without depending on the inbox module. */
export type ForwardContextSource = "daemon" | "model";

/** A context block of the note: text, who wrote it, and whether it came from a run that read third-party content. */
export interface ForwardContextBlock {
  text: string;
  source: ForwardContextSource;
  fromTaintedRun: boolean;
}

function hhmm(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Note body: only the daemon and the owner write here (watch labels and instructions are the owner's). It says what
 * arrived, that the owner has decided nothing, what the session may do and what it must never do, and how to return
 * the result.
 */
export function forwardBody(input: {
  job: WatchJob;
  target: WatchTarget;
  account: string;
  chatId: string;
  sessionId: string;
  at: number;
}): string {
  const { job, target, account, chatId, sessionId } = input;
  const instructions = job.instructions.trim();
  const arrivedParams = {
    watch: safe(job.name),
    time: hhmm(input.at),
    chat: safe(target.label),
    account: safe(account),
  };
  return [
    t("watchTeams.forwardText.body.header"),
    target.kind === "group"
      ? t("watchTeams.forwardText.body.arrivedInGroup", arrivedParams)
      : t("watchTeams.forwardText.body.arrivedInConversation", arrivedParams),
    t("watchTeams.forwardText.body.contextRules"),
    t("watchTeams.forwardText.body.whatToDo"),
    t("watchTeams.forwardText.body.stepPrepare"),
    t("watchTeams.forwardText.body.stepDoNotSend"),
    t("watchTeams.forwardText.body.stepHandBack", { session: sessionId }),
    t("watchTeams.forwardText.body.stepReadChat", { chatId: shellQuote(chatId), account }),
    instructions
      ? t("watchTeams.forwardText.body.instructions", { instructions })
      : t("watchTeams.forwardText.body.noInstructions"),
  ].join("\n");
}

/**
 * Daemon block: the other person's messages, read from Teams on the spot (the most recent of the burst), one per
 * line, author and text as a JSON string. Up to `FORWARD_CONTEXT_MAX_CHARS`, with a visible cut marker.
 */
export function thirdPartyBlock(messages: readonly TeamsMessageView[]): ForwardContextBlock | null {
  const theirs = messages
    .filter((m) => !m.fromSelf)
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_MESSAGES);
  if (theirs.length === 0) return null;
  const lines = theirs.map((m) => {
    const author = JSON.stringify(
      thirdPartyText(m.author ?? "", MAX_AUTHOR_CHARS) || t("watchTeams.forwardText.block.unknownAuthor"),
    );
    return `• ${author}, ${hhmm(m.at)}: ${JSON.stringify(thirdPartyText(m.text, MAX_MESSAGE_CHARS))}`;
  });
  const text = [t("watchTeams.forwardText.block.thirdPartyHeader"), ...lines].join("\n");
  return {
    text: clipWithMarker(text, FORWARD_CONTEXT_MAX_CHARS, t("watchTeams.forwardText.block.cutNote")),
    source: "daemon",
    fromTaintedRun: true,
  };
}

/** Model block: the request summary, written from third-party text (data, may contain errors). */
export function taskBlock(task: string): ForwardContextBlock {
  const text = t("watchTeams.forwardText.block.taskSummary", {
    task: JSON.stringify(thirdPartyText(task, MAX_TASK_CHARS)),
  });
  return {
    text: clipWithMarker(text, FORWARD_CONTEXT_MAX_CHARS, t("watchTeams.forwardText.block.cutNote")),
    source: "model",
    fromTaintedRun: true,
  };
}

/** Why it was not forwarded, as fixed text for the owner. */
export type WatchForwardRefusal =
  | "box_disabled"
  | "session_not_found"
  | "watch_changed"
  | "rate_limited"
  | "refused";

function refusalText(reason: WatchForwardRefusal): string {
  switch (reason) {
    case "box_disabled":
      return t("watchTeams.forwardText.refusal.boxDisabled");
    case "session_not_found":
      return t("watchTeams.forwardText.refusal.sessionNotFound");
    case "watch_changed":
      return t("watchTeams.forwardText.refusal.watchChanged");
    case "rate_limited":
      return t("watchTeams.forwardText.refusal.rateLimited");
    case "refused":
      return t("watchTeams.forwardText.refusal.refused");
  }
}

function shownSession(name: string): string {
  return safe(name);
}

function taskQuote(task: string): string {
  return JSON.stringify(thirdPartyText(task, MAX_TASK_CHARS));
}

/** Line to the owner: forwarded. The summary is the model's, from third-party text: quoted and labeled as such. */
export function forwardedNotice(input: {
  target: WatchTarget;
  sessionName: string;
  task: string;
  deliveryNote: string;
}): string {
  return [
    t("watchTeams.forwardText.notice.forwarded", {
      chat: safe(input.target.label),
      session: shownSession(input.sessionName),
    }),
    t("watchTeams.forwardText.notice.taskSummary", { task: taskQuote(input.task) }),
    input.deliveryNote,
  ]
    .filter((line) => line.trim() !== "")
    .join("\n");
}

/** Line to the owner: the model thinks the request needs a decision from them; nothing was forwarded. */
export function needsOwnerNotice(target: WatchTarget, task: string): string {
  return [
    t("watchTeams.forwardText.notice.needsOwner", { chat: safe(target.label) }),
    t("watchTeams.forwardText.notice.taskSummary", { task: taskQuote(task) }),
  ].join("\n");
}

/** Line to the owner: could not assess whether the message asks for work; nothing was forwarded. */
export function unavailableNotice(target: WatchTarget): string {
  return t("watchTeams.forwardText.notice.unavailable", { chat: safe(target.label) });
}

/**
 * Cap of notes from ONE watch into the inbox, per hour, so a busy chat does not exhaust the session inbox's cap (30
 * per hour, counting the owner's own notes).
 */
export const WATCH_FORWARDS_PER_HOUR = 10;

/** Line to the owner (at most one per hour per watch): the watch reached the forwarding cap. */
export function forwardLimitNotice(job: WatchJob): string {
  return t("watchTeams.forwardText.notice.limit", {
    watch: safe(job.name),
    limit: WATCH_FORWARDS_PER_HOUR,
  });
}

/** Line to the owner: assessed as a work request, but delivery to the inbox failed. */
export function forwardFailedNotice(target: WatchTarget, reason: WatchForwardRefusal): string {
  return t("watchTeams.forwardText.notice.failed", {
    chat: safe(target.label),
    reason: refusalText(reason),
  });
}
