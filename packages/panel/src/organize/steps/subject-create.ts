import type { Subject } from "../../contracts/domain.js";
import { ChangeOp, ChangeTargetKind, OrganizeActor, SubjectState } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { forbidden } from "../errors.js";
import { assertUnlocked, storedActorOf } from "../guards.js";
import { assertActiveGroup, requireGroup } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/** Creates an empty open subject, optionally inside an active folder (never for the classifier: outside any folder). */
export const subjectCreate: StepHandler<StepInput<"subject_create">> = async (context, input) => {
  const { data } = context;
  const groupId = input.groupId ?? null;
  if (groupId !== null) {
    if (context.actor === OrganizeActor.Classifier)
      throw forbidden("the classifier creates subjects outside any folder");
    const group = await requireGroup(data, groupId);
    assertActiveGroup(group);
    assertUnlocked(context.actor, ChangeTargetKind.Group, group);
    // The decision rests on a folder this step does not write: a concurrent archive or lock must conflict (S-12, S-13).
    await data.guards.touchGroup(group.id);
  }
  const at = context.now();
  const subject: Subject = {
    id: data.newId(),
    title: input.title,
    titleBy: context.actor,
    status: input.status ?? "",
    state: SubjectState.Open,
    sessions: [],
    openPendingCount: 0,
    lastActivityAt: context.occurredAt ?? at,
    createdAt: at,
    updatedAt: at,
    createdBy: storedActorOf(context.actor),
    groupId,
    locked: false,
    description: null,
    mergedInto: null,
    version: 1,
  };
  await data.subjects.insert(subject);
  await context.record({
    op: ChangeOp.SubjectCreate,
    target: { kind: ChangeTargetKind.Subject, id: subject.id },
    fields: [ChangeField.Title, ChangeField.Status, ChangeField.GroupId, ChangeField.State],
    before: {},
    after: { title: subject.title, status: subject.status, groupId },
    subjectIds: [subject.id],
    groupIds: groupId === null ? [] : [groupId],
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Subject, id: subject.id }, createdId: subject.id },
    touched: { subjectIds: [subject.id], groupIds: groupId === null ? [] : [groupId] },
  };
};
