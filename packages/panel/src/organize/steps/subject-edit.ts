import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { noChange } from "../errors.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

/** Sets the status or the description. The caller writes the final text; the server never combines texts. */
export const subjectEdit: StepHandler<StepInput<"subject_edit">> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  const current = subject[input.field];
  if (current === input.value) throw noChange(ChangeTargetKind.Subject, subject.id);
  return writeSubject(context, {
    op: ChangeOp.SubjectEdit,
    subject,
    // `field` and `value` are tied by the input schema (status: string, description: string or null).
    patch: input.field === "status" ? { status: input.value } : { description: input.value },
    fields: [input.field],
    before: { [input.field]: current },
    after: { [input.field]: input.value },
  });
};
