import type { OrganizeStepBody } from "@wa-agent/contracts";
import type { OrganizeActor, StepName } from "../contracts/domain.js";
import type { WriteResponse } from "../organize/response.js";
import { runSingleStep } from "../organize/run.js";
import type { StepEnv, StepRequest } from "../organize/types.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

export function envOf(context: ActionContext, actor: OrganizeActor, reason: string | null): StepEnv {
  return { actor, reason, batchId: null, proposalId: null, now: context.now };
}

/**
 * One of the 13 organization steps (`POST /api/organize/<step>` and the matching assistant tool). The author is the
 * actor the HTTP layer resolved from the credential; for the assistant and sessions the reason is required (S-02) and
 * the hourly limit applies (S-09).
 */
export async function organizeStep(
  context: ActionContext,
  tool: StepName,
  body: OrganizeStepBody<StepName>,
  actor: OrganizeActor,
): Promise<WriteResponse> {
  const { reason, expectedVersion, ...input } = body;
  // The route validated `body` with the schema of `tool`, so `input` has the shape that name expects.
  const request = { tool, input, expectedVersion } as StepRequest;
  const result = await runSingleStep(
    context.organize,
    context.limits,
    envOf(context, actor, reason ?? null),
    request,
  );
  const changeId = result.response.changeId;
  publishOutcomes(context, [result.outcome], { changeId });
  return result.response;
}
