import type { GroupPatchBody, GroupWriteResponse } from "@wa-agent/contracts";
import type { z } from "zod";
import type { groupCreateBodySchema } from "../contracts/api.js";
import type { GroupView } from "../contracts/domain.js";
import { OrganizeActor, PanelGroupState, StepName } from "../contracts/domain.js";
import { groupView, listGroups } from "../organize/groups.js";
import { runSingleStep } from "../organize/run.js";
import { type AnyStepRequest, OwnerStepName } from "../organize/types.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";
import { envOf } from "./organize-step.js";

export type GroupCreateBody = z.infer<typeof groupCreateBodySchema>;

export function groupsOf(context: ActionContext, state: PanelGroupState): Promise<GroupView[]> {
  return listGroups(context.organize.read, state);
}

async function runOwnerGroupStep(
  context: ActionContext,
  request: AnyStepRequest,
  reason: string | null,
): Promise<GroupWriteResponse> {
  const env = envOf(context, OrganizeActor.Owner, reason);
  const { outcome, response } = await runSingleStep(context.organize, context.limits, env, request);
  publishOutcomes(context, [outcome], { changeId: response.changeId });
  const change = outcome.changes[0];
  if (change === undefined) throw new Error("a folder step must write a change");
  return {
    group: await groupView(context.organize.read, response.target.id),
    change: { ...change, undone: false },
  };
}

export function createGroup(context: ActionContext, body: GroupCreateBody): Promise<GroupWriteResponse> {
  const { reason, expectedVersion, ...input } = body;
  return runOwnerGroupStep(context, { tool: StepName.GroupCreate, input, expectedVersion }, reason ?? null);
}

/** `PATCH /api/groups/:id` (owner): the four fields of `group_edit`, plus `locked` and `state` (reactivating is the owner's). */
export function patchGroup(
  context: ActionContext,
  groupId: string,
  body: GroupPatchBody,
): Promise<GroupWriteResponse> {
  const reason = body.reason ?? null;
  const expectedVersion = body.expectedVersion;
  if (body.field === "locked") {
    return runOwnerGroupStep(
      context,
      { tool: OwnerStepName.GroupLock, input: { groupId, locked: body.value }, expectedVersion },
      reason,
    );
  }
  if (body.field === "state") {
    const request: AnyStepRequest =
      body.value === PanelGroupState.Archived
        ? { tool: StepName.GroupArchive, input: { groupId }, expectedVersion }
        : { tool: OwnerStepName.GroupReactivate, input: { groupId }, expectedVersion };
    return runOwnerGroupStep(context, request, reason);
  }
  return runOwnerGroupStep(
    context,
    {
      tool: StepName.GroupEdit,
      input: { groupId, field: body.field, value: body.value },
      expectedVersion,
    } as AnyStepRequest,
    reason,
  );
}
