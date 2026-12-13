import type { AskResponse } from "../contracts/api.js";
import { LIMITS, type Outgoing, OutgoingStatus, type Subject } from "../contracts/domain.js";
import type { AskResult } from "../contracts/ports.js";
import { clip } from "./catalog.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

function contextPrefix(context: ActionContext, subject: Subject | null): string {
  if (subject === null) return context.catalog.noSubjectContext;
  const sessions = subject.sessions.map((session) => session.name ?? session.code);
  return context.catalog.subjectContext(subject.title, sessions);
}

/** The daemon's answer, or a `failed` result (with a plain reason) when it could not be reached. */
async function sendToDaemon(
  context: ActionContext,
  message: string,
): Promise<{ result: AskResult; failed: boolean }> {
  try {
    return { result: await context.daemon.askAssistant(message), failed: false };
  } catch {
    const result = { accepted: false, reason: context.catalog.daemonUnavailableReason, runId: null };
    return { result, failed: true };
  }
}

function statusOf(result: AskResult, failed: boolean): OutgoingStatus {
  if (failed) return OutgoingStatus.Failed;
  return result.accepted ? OutgoingStatus.Accepted : OutgoingStatus.Refused;
}

/**
 * Sends the owner's text to the assistant (with the subject as context), records the outcome and an event of
 * kind `panel_message` in the subject. The text is kept even when the assistant is down: the outcome says so.
 */
export async function askAssistant(
  context: ActionContext,
  text: string,
  subjectId: string | null,
): Promise<AskResponse> {
  const subject = subjectId === null ? null : await context.repos.subjects.get(subjectId);
  if (subjectId !== null && subject === null) throw notFound("subject", subjectId);

  const { result, failed } = await sendToDaemon(context, `${contextPrefix(context, subject)}\n${text}`);
  const outgoing: Outgoing = await context.repos.outgoing.create({
    subjectId,
    text,
    status: statusOf(result, failed),
    reason: result.accepted ? null : result.reason,
    runId: result.runId,
    pendingRefs: [],
  });
  const event = await context.repos.events.insert({
    subjectId,
    kind: "panel_message",
    at: context.now(),
    summary: clip(text, LIMITS.eventSummary),
    sessions: [],
    pending: null,
    source: { type: "panel", outgoingId: outgoing.id },
    viewId: null,
    createdBy: "owner",
  });
  if (subjectId !== null) await context.repos.subjects.touch(subjectId, event.at);

  context.bus.publish({ type: "event", eventId: event.id, subjectId });
  if (subjectId !== null) context.bus.publish({ type: "subject", subjectId });
  return { outgoing, event };
}
