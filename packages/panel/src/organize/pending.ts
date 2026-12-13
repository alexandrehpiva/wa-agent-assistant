import {
  ChangeOp,
  type ChangeRecord,
  ChangeTargetKind,
  type PanelEvent,
  PendingStatus,
} from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeData } from "../contracts/organize.js";
import { notFound } from "./errors.js";
import { storedActorOf } from "./guards.js";
import { changeOf } from "./record.js";
import type { StepEnv } from "./types.js";

export interface PendingResult {
  event: PanelEvent;
  /** The row written; null when the item was already in the asked state (nothing changed, nothing recorded). */
  change: ChangeRecord | null;
}

/**
 * Resolves or reopens a pending item and records `pending_resolve` or `pending_reopen` with the author. The subject
 * is recounted, which is a write to it (its version goes up). Not a step of a batch, and not limited by S-09.
 */
export async function setPendingStatus(
  data: OrganizeData,
  env: StepEnv,
  eventId: string,
  status: PendingStatus,
): Promise<PendingResult> {
  const event = await data.events.get(eventId);
  if (event === null) throw notFound("event", eventId);
  if (event.pending === null) throw new ActionError("invalid_input", `event ${eventId} has no pending item`);
  if (event.pending.status === status) return { event, change: null };
  const at = env.now();
  const updated = await data.events.setPendingStatus(eventId, status, storedActorOf(env.actor), at);
  if (event.subjectId !== null) await data.subjects.refresh(event.subjectId, at, null);
  const change = changeOf(data, env, {
    op: status === PendingStatus.Done ? ChangeOp.PendingResolve : ChangeOp.PendingReopen,
    target: { kind: ChangeTargetKind.Event, id: eventId },
    fields: ["pendingStatus"],
    before: { pendingStatus: event.pending.status },
    after: { pendingStatus: status },
    subjectIds: event.subjectId === null ? [] : [event.subjectId],
    groupIds: [],
    affectedEventIds: [eventId],
  });
  await data.changes.insertMany([change]);
  return { event: updated, change };
}
