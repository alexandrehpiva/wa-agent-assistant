/**
 * Applies the `pendingChanges` of a classifier answer. Only structure is checked: the target must be an id the
 * classifier was shown (open pending for resolve and retitle, recently done for reopen) or the pending item opened
 * in this batch by the message with that seq, and the item must still be in the state the change expects (the owner
 * may have acted in the panel meanwhile). Everything else is dropped and counted.
 */
import { type PanelEvent, PendingStatus } from "../contracts/domain.js";
import {
  type ClassifierInput,
  ClassifierWriteResult,
  type ClassifierWriter,
  PendingAction,
  type PendingChange,
  type Repositories,
} from "../contracts/ports.js";

export interface PendingChangesResult {
  resolved: number;
  reopened: number;
  retitled: number;
  discarded: number;
  /** Changes skipped because the owner locked the subject. */
  lockedSkipped: number;
  /** Events changed, for the bus and the subject counters. */
  changedEvents: PanelEvent[];
  /** Ids of the history rows the writes left. */
  changeIds: string[];
}

interface Context {
  repos: Repositories;
  writer: ClassifierWriter;
  input: ClassifierInput;
  /** Event ids of the pending items opened in this batch, by the seq of the message that opened them. */
  openedBySeq: Map<number, string>;
  /** Time recorded as the moment of `resolve`. */
  at: number;
}

function targetId(change: PendingChange, openedBySeq: Map<number, string>): string | undefined {
  return "eventId" in change.target ? change.target.eventId : openedBySeq.get(change.target.seq);
}

/** The status the pending item must have now for the action to make sense. */
function expectedStatus(action: PendingAction): PendingStatus {
  return action === PendingAction.Reopen ? PendingStatus.Done : PendingStatus.Open;
}

/** Whether the classifier may act on this id: shown to it in the right list, or opened in this batch. */
function isShown(change: PendingChange, id: string, context: Context): boolean {
  if (!("eventId" in change.target)) return change.action !== PendingAction.Reopen;
  const list =
    change.action === PendingAction.Reopen ? context.input.recentlyDone : context.input.openPendings;
  return list.some((entry) => entry.eventId === id);
}

interface Applied {
  result: ClassifierWriteResult;
  event: PanelEvent | null;
  changeId: string | null;
}

/** Writes through the engine: the history row, and the lock of the subject for a retitle (S-06). */
async function applyOne(change: PendingChange, id: string, context: Context): Promise<Applied> {
  const { writer, at } = context;
  switch (change.action) {
    case PendingAction.Resolve:
    case PendingAction.Reopen: {
      const status = change.action === PendingAction.Resolve ? PendingStatus.Done : PendingStatus.Open;
      const done = await writer.setPending(id, status, at);
      return { result: ClassifierWriteResult.Applied, event: done.event, changeId: done.changeId };
    }
    case PendingAction.Retitle:
      return writer.retitlePending(id, change.title ?? "");
  }
}

export async function applyPendingChanges(
  changes: PendingChange[],
  context: Context,
): Promise<PendingChangesResult> {
  const result: PendingChangesResult = {
    resolved: 0,
    reopened: 0,
    retitled: 0,
    discarded: 0,
    lockedSkipped: 0,
    changedEvents: [],
    changeIds: [],
  };
  const handled = new Set<string>();
  for (const change of changes) {
    const id = targetId(change, context.openedBySeq);
    const needsTitle = change.action === PendingAction.Retitle && change.title === null;
    if (id === undefined || needsTitle || handled.has(id) || !isShown(change, id, context)) {
      result.discarded += 1;
      continue;
    }
    handled.add(id);
    const current = await context.repos.events.get(id);
    if (current?.pending?.status !== expectedStatus(change.action)) {
      result.discarded += 1;
      continue;
    }
    const applied = await applyOne(change, id, context);
    if (applied.result === ClassifierWriteResult.Locked) {
      result.lockedSkipped += 1;
      continue;
    }
    if (applied.result === ClassifierWriteResult.Unchanged || applied.event === null) {
      result.discarded += 1;
      continue;
    }
    result.changedEvents.push(applied.event);
    if (applied.changeId !== null) result.changeIds.push(applied.changeId);
    if (change.action === PendingAction.Resolve) result.resolved += 1;
    else if (change.action === PendingAction.Reopen) result.reopened += 1;
    else result.retitled += 1;
  }
  return result;
}
