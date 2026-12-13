import type { z } from "zod";
import type { agentEventBodySchema } from "../contracts/api.js";
import type { PanelEvent, Subject } from "../contracts/domain.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

export type AgentEventBody = z.infer<typeof agentEventBodySchema>;

async function subjectFor(context: ActionContext, body: AgentEventBody, at: number): Promise<Subject> {
  if (body.subjectId !== undefined) {
    const existing = await context.repos.subjects.get(body.subjectId);
    if (existing === null) throw notFound("subject", body.subjectId);
    return existing;
  }
  return context.repos.subjects.create({
    title: body.newSubjectTitle ?? "",
    status: body.subjectStatus ?? "",
    sessions: body.sessions,
    createdBy: "agent",
    at,
  });
}

/**
 * Records what the assistant (or a coding session) reports: a note, optionally an open pending item, in an
 * existing subject or in a new one. Also merges the sessions and updates the subject status when given.
 */
export async function agentPostEvent(context: ActionContext, body: AgentEventBody): Promise<PanelEvent> {
  const at = context.now();
  const created = body.subjectId === undefined;
  const subject = await subjectFor(context, body, at);

  const event = await context.repos.events.insert({
    subjectId: subject.id,
    kind: body.kind,
    at,
    summary: body.summary,
    sessions: body.sessions,
    pending:
      body.pendingTitle === undefined
        ? null
        : { title: body.pendingTitle, status: "open", openedAt: at, doneAt: null, doneBy: null },
    source: { type: "agent" },
    viewId: null,
    createdBy: "agent",
  });

  if (!created && (body.sessions.length > 0 || body.subjectStatus !== undefined)) {
    await context.repos.subjects.update(subject.id, {
      addSessions: body.sessions,
      ...(body.subjectStatus === undefined ? {} : { status: body.subjectStatus }),
    });
  }
  await context.repos.subjects.touch(subject.id, at);

  context.bus.publish({ type: "event", eventId: event.id, subjectId: subject.id });
  context.bus.publish({ type: "subject", subjectId: subject.id });
  return event;
}
