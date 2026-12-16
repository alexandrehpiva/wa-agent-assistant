import type { BatchBody, BatchResponse } from "@wa-agent/contracts";
import type { OrganizeActor } from "../contracts/domain.js";
import { runBatch } from "../organize/batch-run.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

/**
 * `POST /api/organize/batch` (`wa_panel_batch`): up to 50 steps in one transaction, all or nothing, with `dryRun` to
 * preview. A refused apply throws the error of the failing step; a dry run always answers, with `ok` false when a step
 * would be refused. The bus hears about an apply after it committed, never about a preview.
 */
export async function organizeBatch(
  context: ActionContext,
  body: BatchBody,
  actor: OrganizeActor,
): Promise<BatchResponse> {
  const result = await runBatch(context.organize, context.limits, {
    actor,
    reason: body.reason ?? null,
    now: context.now,
    steps: body.steps,
    dryRun: body.dryRun === true,
  });
  if (result.batchId !== null) publishOutcomes(context, result.outcomes, { batchId: result.batchId });
  return result.response;
}
