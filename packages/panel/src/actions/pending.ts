import type { Actor, PanelEvent } from "../contracts/domain.js";
import type { ActionContext } from "./context.js";
import { ActionError, notFound } from "./errors.js";

async function requireEventWithPending(context: ActionContext, eventId: string): Promise<PanelEvent> {
  const event = await context.repos.events.get(eventId);
  if (event === null) throw notFound("event", eventId);
  if (event.pending === null) throw new ActionError("invalid_input", `event ${eventId} has no pending item`);
  return event;
}

function publishPendingChange(context: ActionContext, event: PanelEvent): void {
  context.bus.publish({ type: "event", eventId: event.id, subjectId: event.subjectId });
  if (event.subjectId !== null) context.bus.publish({ type: "subject", subjectId: event.subjectId });
}

/** Marks a pending item done. Resolving an item that is already done changes nothing. */
export async function resolvePending(
  context: ActionContext,
  eventId: string,
  by: Actor,
): Promise<PanelEvent> {
  const event = await requireEventWithPending(context, eventId);
  if (event.pending?.status === "done") return event;
  const updated = await context.repos.events.setPending(eventId, "done", by, context.now());
  publishPendingChange(context, updated);
  return updated;
}

/** Puts a done item back in the open list. Reopening an open item changes nothing. */
export async function reopenPending(context: ActionContext, eventId: string, by: Actor): Promise<PanelEvent> {
  const event = await requireEventWithPending(context, eventId);
  if (event.pending?.status === "open") return event;
  const updated = await context.repos.events.setPending(eventId, "open", by, context.now());
  publishPendingChange(context, updated);
  return updated;
}
