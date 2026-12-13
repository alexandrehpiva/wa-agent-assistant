import type { EventsMoveResponse, OrganizeWriteResponse, SubjectRedirectResponse } from "@wa-agent/contracts";
import { ChangeTargetKind, NO_SUBJECT_TARGET, StepName } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import type { AnyStepRequest, StepOutcome } from "./types.js";

export type WriteResponse = OrganizeWriteResponse | EventsMoveResponse | SubjectRedirectResponse;

/** The version a folder or subject has now; null for an event and for "no subject". */
async function currentVersion(data: OrganizeData, kind: string, id: string): Promise<number | null> {
  if (kind === ChangeTargetKind.Subject && id !== NO_SUBJECT_TARGET)
    return (await data.subjects.get(id))?.version ?? null;
  if (kind === ChangeTargetKind.Group) return (await data.groups.get(id))?.version ?? null;
  return null;
}

/**
 * The answer of a write tool and of `POST /api/organize/<step>` (S-16): identifiers, numbers and states, never text
 * stored in the panel. Read after the step, so versions and counts are the ones the step left (S-10).
 */
export async function writeResponse(
  data: OrganizeData,
  request: AnyStepRequest,
  outcome: StepOutcome,
): Promise<WriteResponse> {
  const target = outcome.effect.target;
  const main = outcome.changes[0];
  if (target === undefined || main === undefined)
    throw new Error("a step must report its target and write a change");
  const base: OrganizeWriteResponse = {
    changeId: main.id,
    target: { kind: target.kind, id: target.id, version: await currentVersion(data, target.kind, target.id) },
  };
  if (request.tool === StepName.EventsMove) {
    const subjects = await data.subjects.getMany(outcome.touched.subjectIds);
    return {
      ...base,
      movedEventIds: outcome.effect.movedEventIds ?? [],
      subjects: await Promise.all(
        subjects.map(async (subject) => ({
          id: subject.id,
          eventCount: await data.events.countBySubject(subject.id),
          openPendingCount: subject.openPendingCount,
        })),
      ),
    };
  }
  if (request.tool === StepName.SubjectRedirect)
    return { ...base, repointed: outcome.effect.repointed ?? [] };
  return base;
}
