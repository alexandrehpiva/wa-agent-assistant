import { ChangeOp, ChangeTargetKind, NO_SUBJECT_TARGET, type PanelEvent } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange, notFound } from "../errors.js";
import { assertExpectedVersion, assertUnlocked } from "../guards.js";
import { assertLive, requireSubject } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/**
 * Moves events (and the pending items they hold) to a subject, or out of every subject. Sets `movedFrom`, recounts and
 * bumps the version of every subject that lost or gained events, and raises the destination's `lastActivityAt` to the
 * newest moved event. Events already in the destination are left out of the move.
 */
export const eventsMove: StepHandler<StepInput<"events_move">> = async (context, input, expectedVersion) => {
  const { data } = context;
  const found = await data.events.getMany(input.eventIds);
  const byId = new Map(found.map((event) => [event.id, event]));
  const events: PanelEvent[] = [];
  for (const id of input.eventIds) {
    const event = byId.get(id);
    if (event === undefined) throw notFound("event", id);
    events.push(event);
  }

  const destinationId = input.toSubjectId;
  const destination = destinationId === null ? null : await requireSubject(data, destinationId);
  if (destination !== null) {
    assertUnlocked(context.actor, ChangeTargetKind.Subject, destination);
    assertExpectedVersion(ChangeTargetKind.Subject, destination, expectedVersion);
    assertLive(destination);
  }

  const moving = events.filter((event) => event.subjectId !== destinationId);
  const targetId = destinationId ?? NO_SUBJECT_TARGET;
  if (moving.length === 0) throw noChange(ChangeTargetKind.Subject, targetId);

  const sourceIds = [
    ...new Set(moving.flatMap((event) => (event.subjectId === null ? [] : [event.subjectId]))),
  ];
  for (const source of await data.subjects.getMany(sourceIds)) {
    assertUnlocked(context.actor, ChangeTargetKind.Subject, source);
  }

  const at = context.now();
  await data.events.move(
    moving.map((event) => ({ id: event.id, subjectId: destinationId, movedFrom: event.subjectId })),
  );
  for (const source of sourceIds) await data.subjects.refresh(source, at, null);
  if (destination !== null) {
    await data.subjects.refresh(destination.id, at, Math.max(...moving.map((event) => event.at)));
  }

  const subjectIds = destination === null ? sourceIds : [...sourceIds, destination.id];
  const movedEventIds = moving.map((event) => event.id);
  await context.record({
    op: ChangeOp.EventsMove,
    target: { kind: ChangeTargetKind.Subject, id: targetId },
    fields: [ChangeField.Events],
    before: {
      moved: moving.map((event) => ({
        eventId: event.id,
        subjectId: event.subjectId,
        movedFrom: event.movedFrom,
      })),
    },
    after: { subjectId: destinationId },
    subjectIds,
    groupIds: [],
    affectedEventIds: movedEventIds,
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Subject, id: targetId }, movedEventIds },
    touched: { subjectIds, groupIds: [] },
  };
};
