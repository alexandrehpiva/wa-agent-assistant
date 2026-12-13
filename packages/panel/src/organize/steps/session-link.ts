import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { mergeSessions } from "../../contracts/sessions.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

/** Links a work session to a subject; the same code can be linked to several subjects. */
export const sessionLink: StepHandler<StepInput<"session_link">> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  const sessions = mergeSessions(subject.sessions, [{ code: input.code, name: input.name ?? null }]);
  if (JSON.stringify(sessions) === JSON.stringify(subject.sessions)) {
    throw noChange(ChangeTargetKind.Subject, subject.id);
  }
  return writeSubject(context, {
    op: ChangeOp.SessionLink,
    subject,
    patch: { sessions },
    fields: [ChangeField.Sessions],
    before: { sessions: subject.sessions },
    after: { sessions },
  });
};
