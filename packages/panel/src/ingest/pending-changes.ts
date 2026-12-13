/**
 * Applies the `pendingChanges` of a classifier answer. Only structure is checked: the target must be an id the
 * classifier was shown (open pending for resolve and retitle, recently done for reopen) or the pending item opened
 * in this batch by the message with that seq, and the item must still be in the state the change expects (the owner
 * may have acted in the panel meanwhile). Everything else is dropped and counted.
 */
import { Actor, type PanelEvent, PendingStatus } from "../contracts/domain.js";
import {
  type ClassifierInput,
  PendingAction,
  type PendingChange,
  type Repositories,
} from "../contracts/ports.js";

export interface PendingChangesResult {
  resolved: number;
  reopened: number;
  retitled: number;
  discarded: number;
  /** Events changed, for the bus and the subject counters. */
  changedEvents: PanelEvent[];
}

interface Context {
  repos: Repositories;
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

async function applyOne(change: PendingChange, id: string, context: Context): Promise<PanelEvent> {
  const { events } = context.repos;
  switch (change.action) {
    case PendingAction.Resolve:
      return events.setPending(id, PendingStatus.Done, Actor.Classifier, context.at);
    case PendingAction.Reopen:
      return events.setPending(id, PendingStatus.Open, Actor.Classifier, context.at);
    case PendingAction.Retitle:
      return events.retitlePending(id, change.title ?? "");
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
    changedEvents: [],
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
    result.changedEvents.push(await applyOne(change, id, context));
    if (change.action === PendingAction.Resolve) result.resolved += 1;
    else if (change.action === PendingAction.Reopen) result.reopened += 1;
    else result.retitled += 1;
  }
  return result;
}
