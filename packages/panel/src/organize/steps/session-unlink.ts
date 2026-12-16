import { ChangeOp, ChangeTargetKind } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { noChange } from "../errors.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject, writeSubject } from "./subject-common.js";

export const sessionUnlink: StepHandler<StepInput<"session_unlink">> = async (
  context,
  input,
  expectedVersion,
) => {
  const subject = await loadWritableSubject(context, input.subjectId, expectedVersion);
  const sessions = subject.sessions.filter((session) => session.code !== input.code);
  if (sessions.length === subject.sessions.length) throw noChange(ChangeTargetKind.Subject, subject.id);
  return writeSubject(context, {
    op: ChangeOp.SessionUnlink,
    subject,
    patch: { sessions },
    fields: [ChangeField.Sessions],
    before: { sessions: subject.sessions },
    after: { sessions },
  });
};
