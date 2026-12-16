import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

/** Closes or reopens a subject. S-14: a merged or archived subject cannot change state (checked when loading it). */
export const subjectState: StepHandler<StepInput<"subject_state">> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  if (subject.state === input.state) throw noChange(ChangeTargetKind.Subject, subject.id);
  return writeSubject(context, {
    op: ChangeOp.SubjectState,
    subject,
    patch: { state: input.state },
    fields: [ChangeField.State],
    before: { state: subject.state },
    after: { state: input.state },
  });
};
