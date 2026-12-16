import type { Change } from "../contracts/bus.js";
import type { StepOutcome, Touched } from "../organize/types.js";
import type { ActionContext } from "./context.js";

/**
 * Publishes what a committed write touched: one `organize` notice (the batch, or the change when it is a single one),
 * then a `group` notice per folder, a `subject` notice per subject and an `event` notice per moved event. Called only
 * after the transaction returned, so a notice never announces something that was rolled back.
 */
export function publishTouched(
  context: ActionContext,
  touched: Touched,
  movedEventIds: readonly string[],
  origin: { batchId: string } | { changeId: string },
): void {
  const notices: Change[] = [{ type: "organize", ...origin }];
  for (const eventId of movedEventIds) notices.push({ type: "event", eventId, subjectId: null });
  for (const groupId of new Set(touched.groupIds)) notices.push({ type: "group", groupId });
  for (const subjectId of new Set(touched.subjectIds)) notices.push({ type: "subject", subjectId });
  for (const notice of notices) context.bus.publish(notice);
}

export function publishOutcomes(
  context: ActionContext,
  outcomes: readonly StepOutcome[],
  origin: { batchId: string } | { changeId: string },
): void {
  const touched: Touched = { subjectIds: [], groupIds: [] };
  const moved: string[] = [];
  for (const outcome of outcomes) {
    touched.groupIds.push(...outcome.touched.groupIds);
    touched.subjectIds.push(...outcome.touched.subjectIds);
    moved.push(...(outcome.effect.movedEventIds ?? []));
  }
  publishTouched(context, touched, moved, origin);
}
