import type { SubjectPatchResponse } from "@wa-agent/contracts";
import type { z } from "zod";
import type { subjectPatchSchema } from "../contracts/api.js";
import { OrganizeActor, StepName } from "../contracts/domain.js";
import { executeStep } from "../organize/executor.js";
import { requireSubject } from "../organize/load.js";
import { type AnyStepRequest, OwnerStepName } from "../organize/types.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

export type SubjectPatchBody = z.infer<typeof subjectPatchSchema>;

/** One step per field present, in the order the owner screen shows them; `locked` last. */
function requestsOf(id: string, patch: SubjectPatchBody): AnyStepRequest[] {
  const requests: AnyStepRequest[] = [];
  if (patch.title !== undefined) {
    requests.push({ tool: StepName.SubjectRename, input: { subjectId: id, title: patch.title } });
  }
  if (patch.state !== undefined) {
    requests.push({ tool: StepName.SubjectState, input: { subjectId: id, state: patch.state } });
  }
  if (patch.status !== undefined) {
    requests.push({
      tool: StepName.SubjectEdit,
      input: { subjectId: id, field: "status", value: patch.status },
    });
  }
  if (patch.description !== undefined) {
    requests.push({
      tool: StepName.SubjectEdit,
      input: { subjectId: id, field: "description", value: patch.description },
    });
  }
  if (patch.groupId !== undefined) {
    requests.push({ tool: StepName.SubjectMove, input: { subjectId: id, groupId: patch.groupId } });
  }
  if (patch.locked !== undefined) {
    requests.push({ tool: OwnerStepName.SubjectLock, input: { subjectId: id, locked: patch.locked } });
  }
  return requests;
}

/**
 * `PATCH /api/subjects/:id` (owner): each field present is its own step and its own change, all in one batch and one
 * transaction (if one is refused, none is applied). `expectedVersion` is checked against the subject before the patch.
 */
export async function patchSubject(
  context: ActionContext,
  id: string,
  patch: SubjectPatchBody,
): Promise<SubjectPatchResponse> {
  const requests = requestsOf(id, patch);
  const [first, ...rest] = requests;
  if (first === undefined) throw new Error("the patch schema requires at least one field");
  const withVersion: AnyStepRequest[] = [{ ...first, expectedVersion: patch.expectedVersion }, ...rest];

  const done = await context.organize.transaction(async (data) => {
    await requireSubject(data, id);
    const batchId = data.newId();
    const env = {
      actor: OrganizeActor.Owner,
      reason: patch.reason ?? null,
      batchId,
      proposalId: null,
      now: context.now,
    };
    const outcomes = [];
    for (const request of withVersion) outcomes.push(await executeStep(data, env, request));
    const subject = await requireSubject(data, id);
    return { batchId, outcomes, subject };
  });
  publishOutcomes(context, done.outcomes, { batchId: done.batchId });
  return {
    subject: done.subject,
    changes: done.outcomes
      .flatMap((outcome) => outcome.changes)
      .map((change) => ({ ...change, undone: false })),
  };
}
