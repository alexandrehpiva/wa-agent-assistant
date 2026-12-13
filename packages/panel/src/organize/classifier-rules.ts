/**
 * What the classifier's writes do when there is nothing to write, decided from the stored records alone. One place, so
 * the writer over the engine and the in-memory writer of the ingestion tests cannot drift apart: the engine stays the
 * authority inside its transaction (a race is still refused there), these functions say what to expect before it.
 */
import { type PanelEvent, type Subject, SubjectState } from "../contracts/domain.js";
import { ClassifierWriteResult } from "../contracts/ports.js";

/**
 * A new status for a subject: the owner's lock refuses the classifier (S-06), a subject that is merged or archived is
 * not written (S-14), and the same status is no change. Otherwise it is applied.
 */
export function statusWriteVerdict(subject: Subject, status: string): ClassifierWriteResult {
  if (subject.locked) return ClassifierWriteResult.Locked;
  if (subject.state === SubjectState.Merged || subject.state === SubjectState.Archived) {
    return ClassifierWriteResult.Unchanged;
  }
  if (subject.status === status) return ClassifierWriteResult.Unchanged;
  return ClassifierWriteResult.Applied;
}

/**
 * A new title for the pending item of `event`, whose subject is `holder` (null: no subject): a lock on the subject
 * refuses it (S-06); the same title is no change. The event must have a pending item (`requirePendingItem`).
 */
export function retitleWriteVerdict(
  event: PanelEvent,
  holder: Subject | null,
  title: string,
): ClassifierWriteResult {
  if (holder?.locked === true) return ClassifierWriteResult.Locked;
  if (event.pending?.title === title) return ClassifierWriteResult.Unchanged;
  return ClassifierWriteResult.Applied;
}
