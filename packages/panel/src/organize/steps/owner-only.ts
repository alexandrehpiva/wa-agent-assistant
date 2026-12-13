import { ChangeOp, ChangeTargetKind, PanelGroupState } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import { assertExpectedVersion } from "../guards.js";
import { requireGroup, requireSubject } from "../load.js";
import type { OwnerStepInputs, StepHandler } from "../types.js";

/** Lock or unlock a subject. Owner only; the executor refuses any other actor before this runs. */
export const subjectLock: StepHandler<OwnerStepInputs["subject_lock"]> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await requireSubject(context.data, input.subjectId);
  assertExpectedVersion(ChangeTargetKind.Subject, subject, expectedVersion);
  if (subject.locked === input.locked) throw noChange(ChangeTargetKind.Subject, subject.id);
  await context.data.subjects.update(subject.id, { locked: input.locked }, context.now());
  await context.record({
    op: ChangeOp.SubjectEdit,
    target: { kind: ChangeTargetKind.Subject, id: subject.id },
    fields: [ChangeField.Locked],
    before: { locked: subject.locked },
    after: { locked: input.locked },
    subjectIds: [subject.id],
    groupIds: [],
  });
  return {
    effect: {
      target: { kind: ChangeTargetKind.Subject, id: subject.id },
      fields: { locked: { changed: true } },
    },
    touched: { subjectIds: [subject.id], groupIds: [] },
  };
};

/** Lock or unlock a folder. Owner only. */
export const groupLock: StepHandler<OwnerStepInputs["group_lock"]> = async (
  context,
  input,
  expectedVersion,
) => {
  const group = await requireGroup(context.data, input.groupId);
  assertExpectedVersion(ChangeTargetKind.Group, group, expectedVersion);
  if (group.locked === input.locked) throw noChange(ChangeTargetKind.Group, group.id);
  await context.data.groups.update(group.id, { locked: input.locked }, context.now());
  await context.record({
    op: ChangeOp.GroupEdit,
    target: { kind: ChangeTargetKind.Group, id: group.id },
    fields: [ChangeField.Locked],
    before: { locked: group.locked },
    after: { locked: input.locked },
    subjectIds: [],
    groupIds: [group.id],
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Group, id: group.id }, fields: { locked: { changed: true } } },
    touched: { subjectIds: [], groupIds: [group.id] },
  };
};

/** Reactivates an archived folder. Owner only (the assistant can archive but never bring a folder back). */
export const groupReactivate: StepHandler<OwnerStepInputs["group_reactivate"]> = async (
  context,
  input,
  expectedVersion,
) => {
  const group = await requireGroup(context.data, input.groupId);
  assertExpectedVersion(ChangeTargetKind.Group, group, expectedVersion);
  if (group.state === PanelGroupState.Active) throw noChange(ChangeTargetKind.Group, group.id);
  await context.data.groups.update(group.id, { state: PanelGroupState.Active }, context.now());
  await context.record({
    op: ChangeOp.GroupEdit,
    target: { kind: ChangeTargetKind.Group, id: group.id },
    fields: [ChangeField.State],
    before: { state: PanelGroupState.Archived },
    after: { state: PanelGroupState.Active },
    subjectIds: [],
    groupIds: [group.id],
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Group, id: group.id }, fields: { state: { changed: true } } },
    touched: { subjectIds: [], groupIds: [group.id] },
  };
};
