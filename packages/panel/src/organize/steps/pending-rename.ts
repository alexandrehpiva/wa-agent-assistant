import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange, notFound } from "../errors.js";
import { assertUnlocked, titleAuthorOf } from "../guards.js";
import { requirePendingItem } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/** Sets the title of the pending item of an event. S-06: refused when the event's subject is locked. */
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
  if (pending.title === input.title) throw noChange(ChangeTargetKind.Event, event.id);
  await data.events.setPendingTitle(event.id, input.title, context.actor);
  const subjectIds = event.subjectId === null ? [] : [event.subjectId];
  await context.record({
    op: ChangeOp.PendingRename,
    target: { kind: ChangeTargetKind.Event, id: event.id },
    fields: [ChangeField.PendingTitle],
    before: {
      pendingTitle: pending.title,
      titleBy: titleAuthorOf({ ...pending, createdBy: event.createdBy }),
    },
    after: { pendingTitle: input.title, titleBy: context.actor },
    subjectIds,
    groupIds: [],
    affectedEventIds: [event.id],
  });
  return {
    effect: {
      target: { kind: ChangeTargetKind.Event, id: event.id },
      fields: { pendingTitle: { changed: true } },
    },
    touched: { subjectIds, groupIds: [] },
  };
};
