/**
 * Fixed texts of the group assistant, in English, with no em dash or guillemets. Nothing here comes from the model:
 * what the group reads about the outcome of a schedule change is what the DAEMON applied, not what the model said.
 */
import type { ScheduleDenial, SessionDenial } from "./constants.js";
import type { ScheduleResult } from "./schedule.js";

const DENIAL_WORDS: Readonly<Record<ScheduleDenial, string>> = {
  routine_not_allowed: "that routine is not allowed for me to change",
  invalid_time: "the time is not valid (use HH:MM, from 00:00 to 23:59)",
  no_times: "no time was given",
  too_many_per_day: "it would exceed the daily limit of runs",
  cron_not_simple:
    "that routine does not run at a simple daily time, so only whoever created it can change it",
  template_missing: "I could not find the routine",
  nothing_to_change: "it was already that way",
  used_web:
    "I searched the web in this answer, and for safety I do not touch a schedule in the same request: ask again with only the schedule change",
  amesh_failed: "the scheduler refused or did not answer, nothing was changed",
  partial:
    "the scheduler failed halfway through the change and I could not undo everything, so the schedule may be half applied; I already told the owner",
};

/** Line the group reads after the model's answer, with the true outcome of a schedule change request. */
export function scheduleOutcomeLine(result: ScheduleResult): string {
  if (result.ok)
    return `Schedule of ${result.routine} updated: before ${result.before}, now ${result.after}.`;
  return `I did not change the schedule of ${result.routine}: ${DENIAL_WORDS[result.reason]}.`;
}

/** Who prompted a schedule change, as labels only (never a phone number). */
export interface ScheduleOrigin {
  /** Who wrote the request that was served (the burst the assistant answered). */
  requesters: string[];
  /** Who is NOT allowed but wrote in the stretch of the group the model read. */
  unallowed: string[];
}

const joinLabels = (labels: readonly string[]): string => labels.join(", ");

/**
 * Fixed notice to the owner (own chat) on every change the group assistant makes: what changed in words (before,
 * after, local time), who in the group prompted it and, with `undoOffered`, how to go back to the previous time.
 */
export function scheduleOwnerNotice(
  groupName: string,
  result: Extract<ScheduleResult, { ok: true }>,
  origin: ScheduleOrigin,
  undoOffered: boolean,
): string {
  const lines = [
    `The assistant of the group ${groupName} changed the schedule ${result.routine} at the group's request.`,
    `Before: ${result.before}. Now: ${result.after}. Times are in your Mac's local time.`,
    `Who asked in the group: ${origin.requesters.length > 0 ? joinLabels(origin.requesters) : "could not be identified"}.`,
  ];
  if (origin.unallowed.length > 0) {
    lines.push(
      `The assistant also read recent messages from people you did not allow (${joinLabels(origin.unallowed)}): check that the request really came from someone you allowed.`,
    );
  }
  if (undoOffered) {
    lines.push(
      `To go back to the previous time (${result.before}), reply to this notice with "undo" or just 1.`,
    );
  }
  return lines.join("\n");
}

/** Reply to the owner after they ask to undo: what the scheduler shows now. */
export function scheduleUndoneReply(result: ScheduleResult, routine: string): string {
  if (result.ok) return `Undone: ${routine} went back to ${result.after} (it was ${result.before}).`;
  if (result.reason === "nothing_to_change")
    return `${routine} was already at the previous time, so I did not need to change it.`;
  if (result.reason === "partial")
    return `I could not undo everything: the scheduler failed halfway and ${routine} may be half applied. Check with the scheduler.`;
  return `I could not undo the change to ${routine}: ${DENIAL_WORDS[result.reason]}. The card stays open so you can try again.`;
}

/** Fixed notice to the owner when a schedule change failed and the undo failed too (state read from the scheduler). */
export function schedulePartialOwnerNotice(
  groupName: string,
  routine: string,
  state: readonly string[],
): string {
  const now = state.length > 0 ? state.join("; ") : "I could not read the state right now";
  return `A schedule change requested in the group ${groupName} failed halfway and I could not undo everything: ${routine} may be half applied. State now: ${now}. Check with the scheduler.`;
}

export function limitOwnerNotice(groupName: string, maxPerHour: number): string {
  return `The assistant of the group ${groupName} reached the limit of ${maxPerHour} replies per hour. The next messages go unanswered until the hour turns.`;
}

export function suspendedOwnerNotice(groupName: string, failures: number, minutes: number): string {
  return `The assistant of the group ${groupName} failed ${failures} times in a row and stopped for ${minutes} minutes. After that it resumes on its own.`;
}

/** Audio the daemon could not hear (download or transcription failure). */
export const GROUP_VOICE_FAILURE_REPLY =
  "I could not listen to that audio right now. Can you send it as text?";

/** Audio above the size or duration caps of the own chat (`assistant.audio`). */
export const GROUP_VOICE_TOO_LONG_REPLY =
  "That audio is too long for me to listen to. Can you send it as a short text?";

export const GROUP_FAILURE_REPLY = "I could not answer right now. Can you try again in a moment?";

const SESSION_DENIAL_WORDS: Readonly<Record<SessionDenial, string>> = {
  browser_off: "the browser is not turned on for this group",
  used_web:
    "I browsed the web in this answer, and for safety I only open a logged-in session when the request comes directly from you: ask again",
  rate_limited: "I already asked for too many authorizations in the last hour",
  invalid_request: "the session request was invalid",
  denied: "the owner did not authorize it",
  timeout: "the owner did not answer in time",
  unavailable: "I could not ask the owner for the code right now",
  busy: "another code request is already waiting for the owner",
  no_default_browser: "I could not find the owner's browser to copy the session from",
  no_cookies: "the owner's browser has no saved session on those sites",
  error: "something went wrong while preparing the session",
};

/** Line to the group when a logged-in session request did not become a window. */
export function sessionDeniedLine(reason: SessionDenial): string {
  return `I did not open the logged-in session: ${SESSION_DENIAL_WORDS[reason]}. I continue without a login.`;
}

/** Line to the group when the owner authorized: says what the daemon really applied. */
export function sessionOpenedLine(domains: readonly string[], minutes: number): string {
  return `The owner authorized a logged-in session on ${domains.join(", ")} for ${minutes} minutes, only to look (no buying and no changing account data).`;
}
