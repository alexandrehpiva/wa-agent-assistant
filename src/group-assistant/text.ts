/**
 * Fixed texts of the group assistant (catalog `groupAssistant.text.*`). Nothing here comes from the model:
 * what the group reads about the outcome of a schedule change is what the DAEMON applied, not what the model said.
 */
import { t } from "../i18n/index.js";
import type { ScheduleDenial, SessionDenial } from "./constants.js";
import type { ScheduleResult } from "./schedule.js";

const DENIAL_KEYS = {
  routine_not_allowed: "groupAssistant.text.denial.routineNotAllowed",
  invalid_time: "groupAssistant.text.denial.invalidTime",
  no_times: "groupAssistant.text.denial.noTimes",
  too_many_per_day: "groupAssistant.text.denial.tooManyPerDay",
  cron_not_simple: "groupAssistant.text.denial.cronNotSimple",
  template_missing: "groupAssistant.text.denial.templateMissing",
  nothing_to_change: "groupAssistant.text.denial.nothingToChange",
  used_web: "groupAssistant.text.denial.usedWeb",
  amesh_failed: "groupAssistant.text.denial.ameshFailed",
  partial: "groupAssistant.text.denial.partial",
} as const satisfies Record<ScheduleDenial, string>;

function denialWord(reason: ScheduleDenial): string {
  return t(DENIAL_KEYS[reason]);
}

/** Line the group reads after the model's answer, with the true outcome of a schedule change request. */
export function scheduleOutcomeLine(result: ScheduleResult): string {
  if (result.ok)
    return t("groupAssistant.text.scheduleUpdated", {
      routine: result.routine,
      before: result.before,
      after: result.after,
    });
  return t("groupAssistant.text.scheduleNotChanged", {
    routine: result.routine,
    reason: denialWord(result.reason),
  });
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
  const who =
    origin.requesters.length > 0
      ? joinLabels(origin.requesters)
      : t("groupAssistant.text.unidentifiedRequester");
  const lines = [
    t("groupAssistant.text.ownerScheduleChanged", { groupName, routine: result.routine }),
    t("groupAssistant.text.ownerBeforeNow", { before: result.before, after: result.after }),
    t("groupAssistant.text.ownerWhoAsked", { who }),
  ];
  if (origin.unallowed.length > 0) {
    lines.push(t("groupAssistant.text.ownerUnallowedRead", { names: joinLabels(origin.unallowed) }));
  }
  if (undoOffered) {
    lines.push(t("groupAssistant.text.ownerUndoOffer", { before: result.before }));
  }
  return lines.join("\n");
}

/** Reply to the owner after they ask to undo: what the scheduler shows now. */
export function scheduleUndoneReply(result: ScheduleResult, routine: string): string {
  if (result.ok)
    return t("groupAssistant.text.undone", {
      routine,
      after: result.after,
      before: result.before,
    });
  if (result.reason === "nothing_to_change") return t("groupAssistant.text.undoneAlready", { routine });
  if (result.reason === "partial") return t("groupAssistant.text.undonePartial", { routine });
  return t("groupAssistant.text.undoDenied", { routine, reason: denialWord(result.reason) });
}

/** Fixed notice to the owner when a schedule change failed and the undo failed too (state read from the scheduler). */
export function schedulePartialOwnerNotice(
  groupName: string,
  routine: string,
  state: readonly string[],
): string {
  const now = state.length > 0 ? state.join("; ") : t("groupAssistant.text.stateUnreadable");
  return t("groupAssistant.text.ownerPartial", { groupName, routine, state: now });
}

export function limitOwnerNotice(groupName: string, maxPerHour: number): string {
  return t("groupAssistant.text.ownerLimit", { groupName, maxPerHour });
}

export function suspendedOwnerNotice(groupName: string, failures: number, minutes: number): string {
  return t("groupAssistant.text.ownerSuspended", { groupName, failures, minutes });
}

/** Audio the daemon could not hear (download or transcription failure). */
export function groupVoiceFailureReply(): string {
  return t("groupAssistant.text.voiceFailure");
}

/** Audio above the size or duration caps of the own chat (`assistant.audio`). */
export function groupVoiceTooLongReply(): string {
  return t("groupAssistant.text.voiceTooLong");
}

export function groupFailureReply(): string {
  return t("groupAssistant.text.failure");
}

const SESSION_DENIAL_KEYS = {
  browser_off: "groupAssistant.text.sessionDenial.browserOff",
  used_web: "groupAssistant.text.sessionDenial.usedWeb",
  rate_limited: "groupAssistant.text.sessionDenial.rateLimited",
  invalid_request: "groupAssistant.text.sessionDenial.invalidRequest",
  denied: "groupAssistant.text.sessionDenial.denied",
  timeout: "groupAssistant.text.sessionDenial.timeout",
  unavailable: "groupAssistant.text.sessionDenial.unavailable",
  busy: "groupAssistant.text.sessionDenial.busy",
  no_default_browser: "groupAssistant.text.sessionDenial.noDefaultBrowser",
  no_cookies: "groupAssistant.text.sessionDenial.noCookies",
  error: "groupAssistant.text.sessionDenial.error",
} as const satisfies Record<SessionDenial, string>;

/** Line to the group when a logged-in session request did not become a window. */
export function sessionDeniedLine(reason: SessionDenial): string {
  return t("groupAssistant.text.sessionDenied", { reason: t(SESSION_DENIAL_KEYS[reason]) });
}

/** Line to the group when the owner authorized: says what the daemon really applied. */
export function sessionOpenedLine(domains: readonly string[], minutes: number): string {
  return t("groupAssistant.text.sessionOpened", { domains: domains.join(", "), minutes });
}
