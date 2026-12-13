import type { PanelEvent } from "../contracts/domain.js";
import type { EventQuery } from "../contracts/ports.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

export function listEvents(context: ActionContext, query: EventQuery): Promise<PanelEvent[]> {
  return context.repos.events.list(query);
}

/** Moves an event to another subject (or to "no subject"). */
export async function moveEvent(
  context: ActionContext,
  eventId: string,
  subjectId: string | null,
): Promise<PanelEvent> {
  const event = await context.repos.events.get(eventId);
  if (event === null) throw notFound("event", eventId);
  if (subjectId !== null && (await context.repos.subjects.get(subjectId)) === null) {
    throw notFound("subject", subjectId);
  }
  const moved = await context.repos.events.move(eventId, subjectId);
  if (subjectId !== null) await context.repos.subjects.touch(subjectId, moved.at);
  context.bus.publish({ type: "event", eventId: moved.id, subjectId: moved.subjectId });
  if (event.subjectId !== null) context.bus.publish({ type: "subject", subjectId: event.subjectId });
  if (subjectId !== null && subjectId !== event.subjectId)
    context.bus.publish({ type: "subject", subjectId });
  return moved;
}
