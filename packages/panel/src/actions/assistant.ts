import type { AskResponse, PendingRefInput } from "../contracts/api.js";
import {
  LIMITS,
  OrganizeActor,
  type Outgoing,
  OutgoingStatus,
  type PendingRef,
  PendingStatus,
  type Subject,
} from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { AskResult } from "../contracts/ports.js";
import { titleAuthorOf } from "../organize/guards.js";
import { clip, type PendingRefLine } from "./catalog.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";
import { dossierOf } from "./pending-context.js";

/** A pending item the owner referenced, read from the panel's own record. */
export interface ResolvedRef extends PendingRef {
  subjectId: string | null;
  ownerTitle: boolean;
}

/**
 * Reads every referenced pending item from the repository and refuses the ones that cannot be referenced: the event
 * must exist, hold an open pending item and, when the message is about a subject, belong to that subject. The title
 * comes from the record, never from the caller. A repeated id counts once, in the order first given.
 */
export async function resolveRefs(
  context: Pick<ActionContext, "repos">,
  refs: readonly PendingRefInput[],
  subjectId: string | null,
): Promise<ResolvedRef[]> {
  const resolved: ResolvedRef[] = [];
  for (const eventId of new Set(refs.map((ref) => ref.eventId))) {
    const event = await context.repos.events.get(eventId);
    if (event === null) throw notFound("event", eventId);
    if (event.pending === null) {
      throw new ActionError("invalid_input", `event ${eventId} has no pending item`);
    }
    if (event.pending.status !== PendingStatus.Open) {
      throw new ActionError("invalid_input", `the pending item of event ${eventId} is not open`);
    }
    if (subjectId !== null && event.subjectId !== subjectId) {
      throw new ActionError("invalid_input", `the pending item of event ${eventId} is in another subject`);
    }
    resolved.push({
      eventId,
      title: event.pending.title,
      subjectId: event.subjectId,
      ownerTitle: titleAuthorOf({ ...event.pending, createdBy: event.createdBy }) === OrganizeActor.Owner,
    });
  }
  return resolved;
}

function messageFor(
  context: ActionContext,
  subject: Subject | null,
  refs: readonly PendingRefLine[],
  text: string,
): string {
  const lines = [contextPrefix(context, subject)];
  if (refs.length > 0) lines.push(context.catalog.pendingRefsBlock(refs));
  lines.push(text);
  return lines.join("\n");
}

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
  pendingRefs: readonly PendingRefInput[] = [],
): Promise<AskResponse> {
  const subject = subjectId === null ? null : await context.repos.subjects.get(subjectId);
  if (subjectId !== null && subject === null) throw notFound("subject", subjectId);
  const refs = await resolveRefs(context, pendingRefs, subjectId);
  // What the panel holds about each item travels with it, so the assistant starts with the facts.
  const lines: PendingRefLine[] = await Promise.all(
    refs.map(async (ref) => {
      const dossier = await dossierOf(context, ref.eventId);
      return { ...ref, ...(dossier === undefined ? {} : { dossier }) };
    }),
  );

  const { result, failed } = await sendToDaemon(context, messageFor(context, subject, lines, text));
  const outgoing: Outgoing = await context.repos.outgoing.create({
    subjectId,
    text,
    status: statusOf(result, failed),
    reason: result.accepted ? null : result.reason,
    runId: result.runId,
    pendingRefs: refs.map(({ eventId, title }) => ({ eventId, title })),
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
  for (const ref of refs) await context.repos.events.linkOutgoing(ref.eventId, outgoing.id);

  context.bus.publish({ type: "event", eventId: event.id, subjectId });
  for (const ref of refs)
    context.bus.publish({ type: "event", eventId: ref.eventId, subjectId: ref.subjectId });
  if (subjectId !== null) context.bus.publish({ type: "subject", subjectId });
  return { outgoing, event };
}
