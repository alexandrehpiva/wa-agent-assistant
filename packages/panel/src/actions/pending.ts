import {
  type ChangeRecord,
  type OrganizeActor,
  type PanelEvent,
  PendingStatus,
} from "../contracts/domain.js";
import { setPendingStatus } from "../organize/pending.js";
import type { ActionContext } from "./context.js";

/** The event after the call and the change it recorded (`null` when the item was already in that state). */
export interface PendingStatusResult {
  event: PanelEvent;
  changeId: string | null;
}

async function setStatus(
  context: ActionContext,
  eventId: string,
  actor: OrganizeActor,
  status: PendingStatus,
): Promise<PendingStatusResult> {
  const env = { actor, reason: null, batchId: null, proposalId: null, now: context.now };
  const { event, change } = await context.organize.transaction((data) =>
    setPendingStatus(data, env, eventId, status),
  );
  if (change !== null) publishPendingChange(context, event, change);
  return { event, changeId: change?.id ?? null };
}

function publishPendingChange(context: ActionContext, event: PanelEvent, change: ChangeRecord): void {
  context.bus.publish({ type: "organize", changeId: change.id });
  context.bus.publish({ type: "event", eventId: event.id, subjectId: event.subjectId });
  if (event.subjectId !== null) context.bus.publish({ type: "subject", subjectId: event.subjectId });
}

/** Marks a pending item done and records `pending_resolve`. Resolving an item that is already done changes nothing. */
export function resolvePending(
  context: ActionContext,
  eventId: string,
  actor: OrganizeActor,
): Promise<PendingStatusResult> {
  return setStatus(context, eventId, actor, PendingStatus.Done);
}

/** Puts a done item back in the open list and records `pending_reopen`. Reopening an open item changes nothing. */
export function reopenPending(
  context: ActionContext,
  eventId: string,
  actor: OrganizeActor,
): Promise<PendingStatusResult> {
  return setStatus(context, eventId, actor, PendingStatus.Open);
}
