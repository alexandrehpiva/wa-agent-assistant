import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import type { GroupPatch } from "../../contracts/organize.js";
import { noChange } from "../errors.js";
import { assertExpectedVersion, assertUnlocked } from "../guards.js";
import { requireGroup } from "../load.js";
import type { StepHandler, StepInput } from "../types.js";

/** Sets one field of a folder (`title`, `description`, `color` or `order`). */
export const groupEdit: StepHandler<StepInput<"group_edit">> = async (context, input, expectedVersion) => {
  const { data } = context;
  const group = await requireGroup(data, input.groupId);
  assertUnlocked(context.actor, ChangeTargetKind.Group, group);
  assertExpectedVersion(ChangeTargetKind.Group, group, expectedVersion);
  const current = group[input.field];
  if (current === input.value) throw noChange(ChangeTargetKind.Group, group.id);
  // `field` and `value` are tied by the input schema (title: string, order: integer, ...), so the patch is well typed.
  const patch = { [input.field]: input.value } as GroupPatch;
  // A title is text somebody wrote: say who (the readers treat text written by anyone but the owner as unverified).
  if (input.field === "title") patch.titleBy = context.actor;
  await data.groups.update(group.id, patch, context.now());
  await context.record({
    op: ChangeOp.GroupEdit,
    target: { kind: ChangeTargetKind.Group, id: group.id },
    fields: [input.field],
    before: { [input.field]: current },
    after: { [input.field]: input.value },
    subjectIds: [],
    groupIds: [group.id],
  });
  return {
    effect: {
      target: { kind: ChangeTargetKind.Group, id: group.id },
      fields: { [input.field]: { changed: true } },
    },
    touched: { subjectIds: [], groupIds: [group.id] },
  };
};
