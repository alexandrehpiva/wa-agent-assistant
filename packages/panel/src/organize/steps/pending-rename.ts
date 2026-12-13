import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange, notFound } from "../errors.js";
import { assertUnlocked, titleAuthorOf } from "../guards.js";
import { requirePendingItem } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/**
 * Sets the title and/or the detail of the pending item of an event (`detail: null` takes the detail away). Each field
 * is written only when it differs from what the item has now; a call that changes neither is `no_change`. The row
 * lists the fields it wrote, with the author that rides along so an undo gives each one back with its author.
 * S-06: refused when the event's subject is locked.
 */
export const pendingRename: StepHandler<StepInput<"pending_rename">> = async (context, input) => {
  const { data } = context;
  const event = await data.events.get(input.eventId);
  if (event === null) throw notFound("event", input.eventId);
  const pending = requirePendingItem(event);
  if (event.subjectId !== null) {
    const subject = await data.subjects.get(event.subjectId);
    if (subject !== null) {
      assertUnlocked(context.actor, ChangeTargetKind.Subject, subject);
      // The decision rests on the lock of a subject this step does not write: a concurrent lock must conflict (S-06).
      await data.guards.touchSubject(subject.id);
    }
  }
  const titleChanges = input.title !== undefined && input.title !== pending.title;
  const nextDetail = input.detail === undefined ? undefined : input.detail;
  const detailChanges = nextDetail !== undefined && nextDetail !== (pending.detail ?? null);
  if (!titleChanges && !detailChanges) throw noChange(ChangeTargetKind.Event, event.id);

  const fields: string[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  if (titleChanges && input.title !== undefined) {
    await data.events.setPendingTitle(event.id, input.title, context.actor);
    fields.push(ChangeField.PendingTitle);
    before.pendingTitle = pending.title;
    before.titleBy = titleAuthorOf({ ...pending, createdBy: event.createdBy });
    after.pendingTitle = input.title;
    after.titleBy = context.actor;
  }
  if (detailChanges && nextDetail !== undefined) {
    await data.events.setPendingDetail(event.id, nextDetail, nextDetail === null ? null : context.actor);
    fields.push(ChangeField.PendingDetail);
    before.pendingDetail = pending.detail ?? null;
    before.detailBy = pending.detailBy ?? null;
    after.pendingDetail = nextDetail;
    after.detailBy = nextDetail === null ? null : context.actor;
  }
  const subjectIds = event.subjectId === null ? [] : [event.subjectId];
  await context.record({
    op: ChangeOp.PendingRename,
    target: { kind: ChangeTargetKind.Event, id: event.id },
    fields,
    before,
    after,
    subjectIds,
    groupIds: [],
    affectedEventIds: [event.id],
  });
  return {
    effect: {
      target: { kind: ChangeTargetKind.Event, id: event.id },
      fields: Object.fromEntries(fields.map((field) => [field, { changed: true }])),
    },
    touched: { subjectIds, groupIds: [] },
  };
};
