import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import { assertUnlocked } from "../guards.js";
import { assertActiveGroup, requireGroup } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

/**
 * Puts a subject in a folder or takes it out. S-13: only into an active folder. S-06: a locked folder refuses
 * subjects moved into or out of it.
 */
export const subjectMove: StepHandler<StepInput<"subject_move">> = async (
  context,
  input,
  expectedVersion,
) => {
  const { data } = context;
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  const target = input.groupId;
  if (subject.groupId === target) throw noChange(ChangeTargetKind.Subject, subject.id);
  if (target !== null) {
    const destination = await requireGroup(data, target);
    assertActiveGroup(destination);
    assertUnlocked(context.actor, ChangeTargetKind.Group, destination);
    // The decision rests on a folder this step does not write: a concurrent archive or lock must conflict (S-12, S-13).
    await data.guards.touchGroup(destination.id);
  }
  if (subject.groupId !== null) {
    const origin = await data.groups.get(subject.groupId);
    if (origin !== null) {
      assertUnlocked(context.actor, ChangeTargetKind.Group, origin);
      await data.guards.touchGroup(origin.id);
    }
  }
  return writeSubject(context, {
    op: ChangeOp.SubjectMove,
    subject,
    patch: { groupId: target },
    fields: [ChangeField.GroupId],
    before: { groupId: subject.groupId },
    after: { groupId: target },
    groupIds: [subject.groupId, target].filter((id): id is string => id !== null),
  });
};
