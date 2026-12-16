import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import { titleAuthorOf } from "../guards.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

export const subjectRename: StepHandler<StepInput<"subject_rename">> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  if (subject.title === input.title) throw noChange(ChangeTargetKind.Subject, subject.id);
  return writeSubject(context, {
    op: ChangeOp.SubjectRename,
    subject,
    patch: { title: input.title, titleBy: context.actor },
    fields: [ChangeField.Title],
    // `titleBy` rides along so that an undo gives the title back with its author.
    before: { title: subject.title, titleBy: titleAuthorOf(subject) },
    after: { title: input.title, titleBy: context.actor },
  });
};
