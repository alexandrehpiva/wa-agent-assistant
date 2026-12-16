import { ChangeOp, ChangeTargetKind, RuleCode, SubjectState } from "../../contracts/domain.js";
import { ChangeField } from "../change-fields.js";
import { ruleViolation } from "../errors.js";
import { assertUnlocked } from "../guards.js";
import type { StepHandler, StepInput } from "../types.js";
import { loadWritableSubject } from "./subject-common.js";

/**
 * Turns the source into a tombstone pointing at the destination. S-03: the source has no events (so no pending items).
 * S-04: the destination exists, is open or closed, and is not the source. S-05: every tombstone that pointed at the
 * source is re-pointed to the destination (a `repoint` row each, `causedBy` the redirect), so there is never a chain.
 */
export const subjectRedirect: StepHandler<StepInput<"subject_redirect">> = async (
  context,
  input,
  expectedVersion,
) => {
  const { data } = context;
  const source = await loadWritableSubject(context, input.fromSubjectId, expectedVersion);
  const destination = await data.subjects.get(input.toSubjectId);
  const invalid = ruleViolation(RuleCode.DestinationInvalid, {
    kind: ChangeTargetKind.Subject,
    id: input.toSubjectId,
  });
  if (destination === null || destination.id === source.id) throw invalid;
  assertUnlocked(context.actor, ChangeTargetKind.Subject, destination);
  if (destination.state !== SubjectState.Open && destination.state !== SubjectState.Closed) throw invalid;
  // The decision rests on the destination (live, unlocked, not itself being redirected: S-04, S-05, S-06), which this
  // step does not write: a concurrent lock, state change or redirect of it must conflict.
  await data.guards.touchSubject(destination.id);
  if ((await data.events.countBySubject(source.id)) > 0) {
    throw ruleViolation(RuleCode.TombstoneNotEmpty, { kind: ChangeTargetKind.Subject, id: source.id });
  }

  const tombstones = await data.subjects.tombstonesOf(source.id);
  await data.subjects.update(
    source.id,
    { state: SubjectState.Merged, mergedInto: destination.id },
    context.now(),
  );
  const redirect = await context.record({
    op: ChangeOp.SubjectRedirect,
    target: { kind: ChangeTargetKind.Subject, id: source.id },
    fields: [ChangeField.State, ChangeField.MergedInto],
    before: { state: source.state, mergedInto: null },
    after: { state: SubjectState.Merged, mergedInto: destination.id },
    subjectIds: [source.id, destination.id],
    groupIds: [],
  });
  for (const tombstone of tombstones) {
    await data.subjects.update(tombstone.id, { mergedInto: destination.id }, context.now());
    await context.record({
      op: ChangeOp.Repoint,
      target: { kind: ChangeTargetKind.Subject, id: tombstone.id },
      fields: [ChangeField.MergedInto],
      before: { mergedInto: source.id },
      after: { mergedInto: destination.id },
      subjectIds: [tombstone.id, destination.id],
      groupIds: [],
      causedBy: redirect.id,
    });
  }
  const repointed = tombstones.map((tombstone) => tombstone.id);
  return {
    effect: { target: { kind: ChangeTargetKind.Subject, id: source.id }, repointed },
    touched: { subjectIds: [source.id, destination.id, ...repointed], groupIds: [] },
  };
};
