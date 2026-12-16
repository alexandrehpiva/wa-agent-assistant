import type { OrganizeData, OrganizeLimits, OrganizeStore } from "../contracts/organize.js";
import { runSteps } from "./executor.js";
import { assertWithinHourlyLimit } from "./rate-limit.js";
import { type WriteResponse, writeResponse } from "./response.js";
import type { AnyStepRequest, StepEnv, StepOutcome } from "./types.js";

export interface SingleStepResult {
  outcome: StepOutcome;
  response: WriteResponse;
}

/** One step in its own transaction: the hourly limit (S-09, counts 1), the step, and the answer. */
export function runSingleStep(
  store: OrganizeStore,
  limits: OrganizeLimits,
  env: StepEnv,
  request: AnyStepRequest,
): Promise<SingleStepResult> {
  return runWithLimit(store, limits, env, 1, async (data) => {
    const [outcome] = await runSteps(data, env, [request]);
    if (outcome === undefined) throw new Error("the step produced no outcome");
    return { outcome, response: await writeResponse(data, request, outcome) };
  });
}

/** Runs `work` in a transaction after the hourly limit accepted `steps` more steps of this actor. */
export async function runWithLimit<T>(
  store: OrganizeStore,
  limits: OrganizeLimits,
  env: StepEnv,
  steps: number,
  work: (data: OrganizeData) => Promise<T>,
): Promise<T> {
  const limit = await limits.organizeStepsPerHour();
  return store.transaction(async (data) => {
    await assertWithinHourlyLimit(data, env.actor, steps, limit, env.now());
    return work(data);
  });
}
