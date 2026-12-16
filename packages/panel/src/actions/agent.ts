import type { z } from "zod";
import type { agentEventBodySchema } from "../contracts/api.js";
import type { OrganizeActor, PanelEvent, SessionRef, Subject } from "../contracts/domain.js";
import { StepName } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { mergeSessions } from "../contracts/sessions.js";
import { executeStep } from "../organize/executor.js";
import { requireSubject } from "../organize/load.js";
import { followTombstone } from "../organize/redirects.js";
import type { AnyStepRequest, StepEnv, StepOutcome } from "../organize/types.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

export type AgentEventBody = z.infer<typeof agentEventBodySchema>;

export interface AgentPostResult {
  event: PanelEvent;
  /** The tombstone id that was followed to the subject the note went into (S-17). */
  redirectedFrom: string | null;
}

/** The session links the post still needs: the ones that would change the subject (a repeat is not a change). */
function sessionLinksFor(subject: Subject, sessions: SessionRef[]): AnyStepRequest[] {
  const requests: AnyStepRequest[] = [];
  let current = subject.sessions;
  for (const session of sessions) {
    const next = mergeSessions(current, [session]);
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    requests.push({
      tool: StepName.SessionLink,
      input: {
        subjectId: subject.id,
        code: session.code,
        ...(session.name === null ? {} : { name: session.name }),
      },
    });
    current = next;
  }
  return requests;
}

async function targetSubject(
  data: OrganizeData,
  env: StepEnv,
  body: AgentEventBody,
  outcomes: StepOutcome[],
): Promise<{ subject: Subject; redirectedFrom: string | null; steps: AnyStepRequest[] }> {
  if (body.subjectId === undefined) {
    const created = await executeStep(data, env, {
      tool: StepName.SubjectCreate,
      input: {
        title: body.newSubjectTitle ?? "",
        ...(body.subjectStatus === undefined ? {} : { status: body.subjectStatus }),
      },
    });
    outcomes.push(created);
    const subject = await requireSubject(data, created.effect.createdId ?? "");
    return { subject, redirectedFrom: null, steps: sessionLinksFor(subject, body.sessions) };
  }
  const { subject, redirectedFrom } = await followTombstone(data, body.subjectId);
  const steps: AnyStepRequest[] = [];
  if (body.subjectStatus !== undefined && body.subjectStatus !== subject.status) {
    steps.push({
      tool: StepName.SubjectEdit,
      input: { subjectId: subject.id, field: "status", value: body.subjectStatus },
    });
  }
  steps.push(...sessionLinksFor(subject, body.sessions));
  return { subject, redirectedFrom, steps };
}

/**
 * Records what the assistant (or a coding session) reports: a note, optionally an open pending item, in an existing
 * subject or in a new one. A tombstone id is followed (S-17). A new subject, a status and linked sessions are written
 * as organization changes with the author and no reason, in the same transaction as the note, so a status that a lock
 * refuses (S-06) refuses the whole post. The rows a note writes do not count for the hourly limit (S-09).
 */
export async function agentPostEvent(
  context: ActionContext,
  body: AgentEventBody,
  actor: Extract<OrganizeActor, "assistant" | "session">,
): Promise<AgentPostResult> {
  const env: StepEnv = {
    actor,
    reason: null,
    batchId: null,
    proposalId: null,
    now: context.now,
    reasonOptional: true,
  };
  const done = await context.organize.transaction(async (data) => {
    const outcomes: StepOutcome[] = [];
    const { subject, redirectedFrom, steps } = await targetSubject(data, env, body, outcomes);
    for (const step of steps) outcomes.push(await executeStep(data, env, step));
    const at = context.now();
    const event = await data.events.insert(
      {
        subjectId: subject.id,
        kind: body.kind,
        at,
        summary: body.summary,
        sessions: body.sessions,
        pending:
          body.pendingTitle === undefined
            ? null
            : {
                title: body.pendingTitle,
                titleBy: actor,
                ...(body.pendingDetail === undefined ? {} : { detail: body.pendingDetail, detailBy: actor }),
                ...(body.pendingAttention === undefined
                  ? {}
                  : { attention: { reason: body.pendingAttention } }),
                status: "open",
                openedAt: at,
                doneAt: null,
                doneBy: null,
              },
        source: { type: "agent" },
        viewId: null,
        createdBy: "agent",
      },
      at,
    );
    await data.subjects.touch(subject.id, at);
    return { event, subject, redirectedFrom, outcomes };
  });

  for (const outcome of done.outcomes) {
    const change = outcome.changes[0];
    if (change !== undefined) publishOutcomes(context, [outcome], { changeId: change.id });
  }
  context.bus.publish({ type: "event", eventId: done.event.id, subjectId: done.subject.id });
  context.bus.publish({ type: "subject", subjectId: done.subject.id });
  return { event: done.event, redirectedFrom: done.redirectedFrom };
}
