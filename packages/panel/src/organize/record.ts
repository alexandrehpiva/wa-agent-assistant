import type { ChangeRecord } from "../contracts/domain.js";
import { LIMITS } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import type { ChangeDraft, StepEnv } from "./types.js";

/** Builds the change row of a draft with the author, reason, batch and proposal of the environment. */
export function changeOf(data: OrganizeData, env: StepEnv, draft: ChangeDraft): ChangeRecord {
  const affected = draft.affectedEventIds ?? [];
  return {
    id: data.newId(),
    op: draft.op,
    actor: env.actor,
    reason: env.reason,
    target: draft.target,
    fields: draft.fields,
    before: draft.before,
    after: draft.after,
    subjectIds: [...new Set(draft.subjectIds)],
    groupIds: [...new Set(draft.groupIds)],
    affectedEventIds: affected.slice(0, LIMITS.affectedEventIds),
    affectedEventCount: draft.affectedEventCount ?? affected.length,
    batchId: env.batchId,
    causedBy: draft.causedBy ?? null,
    undoOf: draft.undoOf ?? null,
    undoneBy: null,
    proposalId: env.proposalId,
    at: env.now(),
  };
}
