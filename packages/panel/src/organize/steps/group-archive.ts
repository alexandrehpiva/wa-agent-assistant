import { ChangeOp, ChangeTargetKind, PanelGroupState, RuleCode } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange, ruleViolation } from "../errors.js";
import { assertExpectedVersion, assertUnlocked } from "../guards.js";
import { requireGroup } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/** Archives a folder. S-12: only with no subjects in it (the owner screen offers to move them out first). */
export const groupArchive: StepHandler<StepInput<"group_archive">> = async (
  context,
  input,
  expectedVersion,
) => {
  const { data } = context;
  const group = await requireGroup(data, input.groupId);
  assertUnlocked(context.actor, ChangeTargetKind.Group, group);
  assertExpectedVersion(ChangeTargetKind.Group, group, expectedVersion);
  if (group.state === PanelGroupState.Archived) throw noChange(ChangeTargetKind.Group, group.id);
  if ((await data.groups.liveSubjectCount(group.id)) > 0) {
    throw ruleViolation(RuleCode.GroupNotEmpty, { kind: ChangeTargetKind.Group, id: group.id });
  }
  await data.groups.update(group.id, { state: PanelGroupState.Archived }, context.now());
  await context.record({
    op: ChangeOp.GroupArchive,
    target: { kind: ChangeTargetKind.Group, id: group.id },
    fields: [ChangeField.State],
    before: { state: PanelGroupState.Active },
    after: { state: PanelGroupState.Archived },
    subjectIds: [],
    groupIds: [group.id],
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Group, id: group.id }, fields: { state: { changed: true } } },
    touched: { subjectIds: [], groupIds: [group.id] },
  };
};
