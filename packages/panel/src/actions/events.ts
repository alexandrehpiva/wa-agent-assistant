import type { PanelEvent, Subject } from "../contracts/domain.js";
import { OrganizeActor, StepName, SubjectState } from "../contracts/domain.js";
import type { EventQuery } from "../contracts/ports.js";
import { notFound } from "../organize/errors.js";
import { executeStep } from "../organize/executor.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

export interface EventsView {
  events: PanelEvent[];
  /** With a concrete subject: the subject whose events these are (the destination when a tombstone was followed). */
  subject?: Subject;
  /** The tombstone id that was followed (S-17). */
  redirectedFrom?: string;
}

/** Lists events. A tombstone id is followed to the destination and the answer says so. */
export async function listEvents(context: ActionContext, query: EventQuery): Promise<EventsView> {
  const { read } = context.organize;
  if (typeof query.subjectId !== "string") return { events: await read.events.list(query) };
  const requested = await read.subjects.get(query.subjectId);
  if (requested === null) return { events: await read.events.list(query) };
  const destination =
    requested.state === SubjectState.Merged && requested.mergedInto !== null
      ? ((await read.subjects.get(requested.mergedInto)) ?? requested)
      : requested;
  const events = await read.events.list({ ...query, subjectId: destination.id });
  return {
    events,
    subject: destination,
    ...(destination.id === requested.id ? {} : { redirectedFrom: requested.id }),
  };
}

/** Moves an event to another subject (or out of every subject) through `events_move`, so the move is in the history. */
export async function moveEvent(
  context: ActionContext,
  eventId: string,
  subjectId: string | null,
): Promise<PanelEvent> {
  const env = { actor: OrganizeActor.Owner, reason: null, batchId: null, proposalId: null, now: context.now };
  const outcome = await context.organize.transaction((data) =>
    executeStep(data, env, {
      tool: StepName.EventsMove,
      input: { eventIds: [eventId], toSubjectId: subjectId },
    }),
  );
  const change = outcome.changes[0];
  if (change === undefined) throw new Error("events_move must write a change");
  publishOutcomes(context, [outcome], { changeId: change.id });
  const moved = await context.organize.read.events.get(eventId);
  if (moved === null) throw notFound("event", eventId);
  return moved;
}
