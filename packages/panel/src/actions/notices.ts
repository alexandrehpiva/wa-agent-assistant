import type { Change } from "../contracts/bus.js";
import type { StepOutcome } from "../organize/types.js";
import type { ActionContext } from "./context.js";

/**
 * Publishes what a committed write touched: one `organize` notice (the batch, or the change when it is a single one),
 * then a `group` notice per folder, a `subject` notice per subject and an `event` notice per moved event. Called only
 * after the transaction returned, so a notice never announces something that was rolled back.
 */
export function publishOutcomes(
  context: ActionContext,
  outcomes: readonly StepOutcome[],
  origin: { batchId: string } | { changeId: string },
): void {
  const notices: Change[] = [{ type: "organize", ...origin }];
  const groups = new Set<string>();
  const subjects = new Set<string>();
  for (const outcome of outcomes) {
    for (const id of outcome.touched.groupIds) groups.add(id);
    for (const id of outcome.touched.subjectIds) subjects.add(id);
    for (const eventId of outcome.effect.movedEventIds ?? []) {
      notices.push({ type: "event", eventId, subjectId: null });
    }
  }
  for (const groupId of groups) notices.push({ type: "group", groupId });
  for (const subjectId of subjects) notices.push({ type: "subject", subjectId });
  for (const notice of notices) context.bus.publish(notice);
}
