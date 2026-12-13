import { type ChangeOp, ChangeTargetKind, type Subject } from "../../contracts/domain.js";
import type { SubjectPatch } from "../../contracts/organize.js";
import { assertExpectedVersion, assertUnlocked } from "../guards.js";
import { assertLive, requireSubject } from "../load.js";
import type { HandlerResult, StepContext } from "../types.js";

/** Loads a subject for a write and runs the checks every subject step shares: lock (S-06), version (S-07), live (S-14). */
export async function loadWritableSubject(
  context: StepContext,
  id: string,
  expectedVersion: number | undefined,
): Promise<Subject> {
  const subject = await requireSubject(context.data, id);
  assertUnlocked(context.actor, ChangeTargetKind.Subject, subject);
  assertExpectedVersion(ChangeTargetKind.Subject, subject, expectedVersion);
  assertLive(subject);
  return subject;
}

export interface SubjectWrite {
  op: ChangeOp;
  subject: Subject;
  patch: SubjectPatch;
  fields: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  groupIds?: string[];
}

/** Applies the patch to the subject and records the change; the step result names the fields as changed. */
export async function writeSubject(context: StepContext, write: SubjectWrite): Promise<HandlerResult> {
  await context.data.subjects.update(write.subject.id, write.patch, context.now());
  const groupIds = write.groupIds ?? [];
  await context.record({
    op: write.op,
    target: { kind: ChangeTargetKind.Subject, id: write.subject.id },
    fields: write.fields,
    before: write.before,
    after: write.after,
    subjectIds: [write.subject.id],
    groupIds,
  });
  return {
    effect: {
      target: { kind: ChangeTargetKind.Subject, id: write.subject.id },
      fields: Object.fromEntries(write.fields.map((field) => [field, { changed: true }])),
    },
    touched: { subjectIds: [write.subject.id], groupIds },
  };
}
