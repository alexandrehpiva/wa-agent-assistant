import type { BatchResponse, BatchStep } from "@wa-agent/contracts";
import type { OrganizeActor } from "../contracts/domain.js";
import type { OrganizeLimits, OrganizeStore } from "../contracts/organize.js";
import { runBatchSteps } from "./batch.js";
import { reasonRequired } from "./errors.js";
import { isAgentActor } from "./guards.js";
import { assertWithinHourlyLimit } from "./rate-limit.js";
import type { StepEnv, StepOutcome } from "./types.js";

export interface BatchCall {
  actor: OrganizeActor;
  reason: string | null;
  now: () => number;
  steps: readonly BatchStep[];
  dryRun: boolean;
  /** Set when the steps come from applying a proposal. */
  proposalId?: string | null;
  /** The position each step had in what the caller showed, when `steps` is a subset of it. */
  indexes?: readonly number[];
}

export interface BatchResult {
  response: BatchResponse;
  outcomes: StepOutcome[];
  /** The real batch id; null for a dry run. */
  batchId: string | null;
}

/**
 * A batch, spec sections 5.4 and S-08: one transaction, the same executor as a single step, all or nothing. An apply
 * first checks the reason (S-02) and that the hourly limit accepts as many steps as the batch has (S-09), then runs
 * the steps; a refusal aborts everything and is thrown with the position of the step. A dry run runs the same code in a
 * transaction that is aborted afterwards, so it leaves no row, count, version or guard behind, and it neither counts for
 * the limit nor waits for it.
 */
export async function runBatch(
  store: OrganizeStore,
  limits: OrganizeLimits,
  call: BatchCall,
): Promise<BatchResult> {
  if (call.dryRun) return previewBatch(store, call);
  const { actor, now } = call;
  if (isAgentActor(actor) && call.reason === null) throw reasonRequired();
  const limit = await limits.organizeStepsPerHour();
  return store.transaction(async (data) => {
    await assertWithinHourlyLimit(data, actor, call.steps.length, limit, now());
    const batchId = data.newId();
    const run = await runBatchSteps(data, envOf(call, batchId), call.steps, optionsOf(call));
    return { response: { ...run.response, batchId }, outcomes: run.outcomes, batchId };
  });
}

/** A dry run: the same steps in a transaction that is aborted, so nothing it does outlives the call. */
export function previewBatch(store: OrganizeStore, call: BatchCall): Promise<BatchResult> {
  return store.preview(async (data) => {
    const run = await runBatchSteps(data, envOf(call, data.newId()), call.steps, {
      ...optionsOf(call),
      dryRun: true,
    });
    return { response: run.response, outcomes: run.outcomes, batchId: null };
  });
}

const optionsOf = (call: BatchCall) => ({
  dryRun: call.dryRun,
  ...(call.indexes === undefined ? {} : { indexes: call.indexes }),
});

const envOf = (call: BatchCall, batchId: string): StepEnv => ({
  actor: call.actor,
  reason: call.reason,
  batchId,
  proposalId: call.proposalId ?? null,
  now: call.now,
  // A preview is no write: the reason is checked when the batch is applied.
  reasonOptional: call.dryRun,
});
