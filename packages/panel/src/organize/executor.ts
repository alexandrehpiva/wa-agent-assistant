import type { ChangeRecord } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { reasonRequired } from "./errors.js";
import { isAgentActor } from "./guards.js";
import { assertMayRun } from "./permissions.js";
import { changeOf } from "./record.js";
import { STEP_HANDLERS } from "./steps/index.js";
import type { AnyStepRequest, ChangeDraft, StepContext, StepEnv, StepHandler, StepOutcome } from "./types.js";

/** S-02: the assistant and sessions must give a reason (1 to 200 characters, checked by the schema) to write. */
function assertReason(env: StepEnv): void {
  if (isAgentActor(env.actor) && env.reason === null && env.reasonOptional !== true) throw reasonRequired();
}

/**
 * Executes ONE step against `data` (a transaction in production) and returns the rows it wrote and its effect.
 *
 * Contract for callers (a single step, the owner's multi-field patch, and the batch of slice S1b):
 * - a step validates everything before it writes, so a refused step leaves the data as it found it; a dry run can
 *   therefore keep evaluating the next steps after a refusal;
 * - the steps of a batch run in order against the state the previous ones left, all inside one transaction, which the
 *   caller aborts on a failure (or after a dry run);
 * - the hourly limit (S-09) is not checked here: the caller checks it once for the whole call with
 *   `assertWithinHourlyLimit(data, actor, stepCount, ...)`;
 * - bus notices are published by the caller after the transaction commits.
 */
export async function executeStep(
  data: OrganizeData,
  env: StepEnv,
  request: AnyStepRequest,
): Promise<StepOutcome> {
  assertMayRun(env.actor, request);
  assertReason(env);
  const rows: ChangeRecord[] = [];
  const context: StepContext = {
    ...env,
    data,
    async record(draft: ChangeDraft) {
      const row = changeOf(data, env, draft);
      await data.changes.insertMany([row]);
      rows.push(row);
      return row;
    },
  };
  // The handler table is keyed by step name; `StepRequest` ties each input to its name, so the pair is consistent.
  const handler = STEP_HANDLERS[request.tool] as StepHandler<unknown>;
  const result = await handler(context, request.input, request.expectedVersion);
  return { changes: rows, ...result };
}

/** Runs the requests in order, each against the state the previous ones left. A refusal throws and ends the run. */
export async function runSteps(
  data: OrganizeData,
  env: StepEnv,
  requests: readonly AnyStepRequest[],
): Promise<StepOutcome[]> {
  const outcomes: StepOutcome[] = [];
  for (const request of requests) outcomes.push(await executeStep(data, env, request));
  return outcomes;
}
