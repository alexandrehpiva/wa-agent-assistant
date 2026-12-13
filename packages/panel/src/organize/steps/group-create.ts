import {
  ChangeOp,
  ChangeTargetKind,
  DEFAULT_GROUP_COLOR,
  type Group,
  LIMITS,
  OrganizeActor,
  PanelGroupState,
} from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { forbidden } from "../errors.js";
import { isAgentActor } from "../guards.js";
import type { StepHandler, StepInput } from "../types.js";

/** Creates an empty active folder; its `order` is the highest plus one step, so it lands last. */
export const groupCreate: StepHandler<StepInput<"group_create">> = async (context, input) => {
  if (context.actor === OrganizeActor.Classifier) throw forbidden("the classifier never creates folders");
  const { data } = context;
  const highest = await data.groups.highestOrder();
  const at = context.now();
  const group: Group = {
    id: data.newId(),
    title: input.title,
    titleBy: context.actor,
    description: input.description ?? null,
    color: input.color ?? DEFAULT_GROUP_COLOR,
    order: Math.min(LIMITS.groupOrderMax, (highest ?? 0) + LIMITS.groupOrderStep),
    state: PanelGroupState.Active,
    locked: false,
    createdBy:
      isAgentActor(context.actor) || context.actor === OrganizeActor.Owner
        ? context.actor
        : OrganizeActor.Session,
    createdAt: at,
    updatedAt: at,
    version: 1,
  };
  await data.groups.insert(group);
  await context.record({
    op: ChangeOp.GroupCreate,
    target: { kind: ChangeTargetKind.Group, id: group.id },
    fields: [
      ChangeField.Title,
      ChangeField.Description,
      ChangeField.Color,
      ChangeField.Order,
      ChangeField.State,
    ],
    before: {},
    after: { title: group.title, description: group.description, color: group.color, order: group.order },
    subjectIds: [],
    groupIds: [group.id],
  });
  return {
    effect: { target: { kind: ChangeTargetKind.Group, id: group.id }, createdId: group.id },
    touched: { subjectIds: [], groupIds: [group.id] },
  };
};
