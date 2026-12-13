import { ChangeOp } from "@wa-agent/contracts";
import type { UndoTarget } from "../../api/client.js";
import type { ChangeView } from "../../api/types.js";

/** The changes of one card of the history: a lone change, or every change of one batch (undone together). */
export interface ChangeGroup {
  key: string;
  batchId: string | null;
  changes: ChangeView[];
}

/** Groups the changes of a batch under the place of its first one; the order of the list is kept. */
export function groupChanges(changes: readonly ChangeView[]): ChangeGroup[] {
  const groups: ChangeGroup[] = [];
  const byBatch = new Map<string, ChangeGroup>();
  for (const change of changes) {
    const existing = change.batchId ? byBatch.get(change.batchId) : undefined;
    if (existing) {
      existing.changes.push(change);
      continue;
    }
    const group: ChangeGroup = { key: change.id, batchId: change.batchId, changes: [change] };
    groups.push(group);
    if (change.batchId) byBatch.set(change.batchId, group);
  }
  return groups;
}

export const isUndone = (group: ChangeGroup): boolean => group.changes.every((change) => change.undone);

/** An undo is an answer to another change, and a `repoint` goes back with the change that caused it. */
export function undoTargetOf(group: ChangeGroup): UndoTarget | null {
  const [first] = group.changes;
  if (!first || isUndone(group)) return null;
  if (group.changes.some((change) => change.op === ChangeOp.Undo)) return null;
  if (group.batchId) return { batchId: group.batchId };
  return first.causedBy ? null : { changeId: first.id };
}

/** Id of the card a change is shown in, so a blocked undo can point at the change that must go first. */
export function cardIdOf(groups: readonly ChangeGroup[], changeId: string): string | null {
  const group = groups.find((candidate) => candidate.changes.some((change) => change.id === changeId));
  return group ? `change-card-${group.key}` : null;
}
