import { OrganizeActor, StepName } from "../contracts/domain.js";
import { forbidden } from "./errors.js";
import { type AnyStepRequest, OwnerStepName } from "./types.js";

const OWNER_STEPS: ReadonlySet<string> = new Set(Object.values(OwnerStepName));

/**
 * Spec section 2: who may run what. The owner runs anything. The assistant and sessions run the 13 steps (never lock
 * or reactivate). The classifier only creates subjects, edits a status and closes or reopens.
 */
export function assertMayRun(actor: OrganizeActor, request: AnyStepRequest): void {
  if (actor === OrganizeActor.Owner) return;
  if (OWNER_STEPS.has(request.tool)) throw forbidden(`only the owner can run ${request.tool}`);
  if (actor !== OrganizeActor.Classifier) return;
  const allowed =
    request.tool === StepName.SubjectCreate ||
    request.tool === StepName.SubjectState ||
    (request.tool === StepName.SubjectEdit && request.input.field === "status");
  if (!allowed) throw forbidden(`the classifier cannot run ${request.tool}`);
}
