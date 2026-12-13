import {
  ChangeOp,
  type ChangeRecord,
  ChangeTargetKind,
  OrganizeActor,
  RuleCode,
} from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { forbidden, locked, noChange, notFound, reasonRequired, ruleViolation } from "./errors.js";
import { isAgentActor } from "./guards.js";
import { changeOf } from "./record.js";
import type { Touched } from "./types.js";
import { blockersOf, undoBlocked } from "./undo-blockers.js";
import { REVERTERS, type UndoEnv } from "./undo-ops.js";

export type UndoRequest = { changeId: string } | { batchId: string };

export interface UndoOutcome {
  /** The `undo` rows written, in the order they were written (the last change first). */
  undoChangeIds: string[];
  /** The changes that were reverted: the one asked for and what it forced, or the whole batch. */
  revertedChangeIds: string[];
  touched: Touched;
  movedEventIds: string[];
  /** Shared by the `undo` rows of a batch; null for a single change. */
  batchId: string | null;
}

/** The changes one undo reverts, oldest first. */
async function membersOf(data: OrganizeData, request: UndoRequest): Promise<ChangeRecord[]> {
  if ("batchId" in request) {
    const rows = await data.changes.ofBatch(request.batchId);
    const first = rows[0];
    if (first === undefined) throw notFound("batch", request.batchId);
    const open = rows.filter((row) => row.op !== ChangeOp.Undo && row.undoneBy === null);
    if (rows.every((row) => row.op === ChangeOp.Undo)) throw ruleViolation(RuleCode.UndoOfUndo);
    if (open.length === 0) throw noChange(first.target.kind, first.target.id);
    return open;
  }
  const change = await data.changes.get(request.changeId);
  if (change === null) throw notFound("change", request.changeId);
  if (change.op === ChangeOp.Undo) throw ruleViolation(RuleCode.UndoOfUndo);
  // What a redirect forced goes back with the redirect, never on its own: it would leave a chain of tombstones (S-05).
  if (change.causedBy !== null) throw forbidden("this change was forced by another one: undo that one");
  if (change.undoneBy !== null) throw noChange(change.target.kind, change.target.id);
  const forced = (await data.changes.causedBy(change.id)).filter((row) => row.undoneBy === null);
  return [change, ...forced];
}

/** Spec section 6: the owner undoes anything; the assistant and a session only what they themselves wrote. */
function assertMayUndo(actor: OrganizeActor, change: ChangeRecord): void {
  if (actor === OrganizeActor.Owner || actor === change.actor) return;
  throw forbidden(`a change by ${change.actor} can only be undone by the owner or by the same author`);
}

/** For the assistant and sessions: undoing a change on a locked subject or folder is refused (S-06). */
async function assertUnlocked(data: OrganizeData, actor: OrganizeActor, change: ChangeRecord): Promise<void> {
  if (actor === OrganizeActor.Owner) return;
  for (const subject of await data.subjects.getMany(change.subjectIds)) {
    if (subject.locked) throw locked(ChangeTargetKind.Subject, subject.id);
  }
  for (const groupId of change.groupIds) {
    const group = await data.groups.get(groupId);
    if (group?.locked === true) throw locked(ChangeTargetKind.Group, groupId);
  }
}

/**
 * Undoes one change (with what it forced) or a whole batch, all or nothing, inside the transaction `data` is bound to:
 * authority, locks, and the dependency rule are checked for every change first, then the changes are reverted from the
 * last to the first, each writing an `undo` row and marking the original undone. A refusal throws and the caller aborts
 * the transaction. The hourly limit does not apply (S-09).
 */
export async function undoChanges(
  data: OrganizeData,
  env: UndoEnv,
  request: UndoRequest,
): Promise<UndoOutcome> {
  if (isAgentActor(env.actor) && env.reason === null) throw reasonRequired();
  const members = await membersOf(data, request);
  const together = new Set(members.map((member) => member.id));
  const primary = members.filter((member) => member.causedBy === null);

  for (const member of members) assertMayUndo(env.actor, member);
  for (const member of primary) await assertUnlocked(data, env.actor, member);
  const blockers = new Map<string, ChangeRecord>();
  for (const member of primary) {
    for (const blocker of await blockersOf(data, member, together)) blockers.set(blocker.id, blocker);
  }
  if (blockers.size > 0) throw undoBlocked([...blockers.values()]);

  const batchId = "batchId" in request ? data.newId() : null;
  const order = [...members].reverse();
  const undoIds = new Map(order.map((member) => [member.id, data.newId()]));
  const touched: Touched = { subjectIds: [], groupIds: [] };
  const movedEventIds: string[] = [];
  for (const member of order) {
    const revert = REVERTERS[member.op];
    if (revert === undefined) throw new Error(`no undo for a change of op ${member.op}`);
    const reverted = await revert(data, env, member);
    const row = {
      ...changeOf(
        data,
        { actor: env.actor, reason: env.reason, batchId, proposalId: null, now: env.now },
        {
          op: ChangeOp.Undo,
          target: member.target,
          fields: reverted.fields,
          before: reverted.before,
          after: reverted.after,
          subjectIds: member.subjectIds,
          groupIds: member.groupIds,
          affectedEventIds: member.affectedEventIds,
          affectedEventCount: member.affectedEventCount,
          causedBy: member.causedBy === null ? null : (undoIds.get(member.causedBy) ?? null),
          undoOf: member.id,
        },
      ),
      id: undoIds.get(member.id) ?? data.newId(),
    };
    await data.changes.insertMany([row]);
    await data.changes.markUndone(member.id, row.id);
    touched.subjectIds.push(...reverted.touched.subjectIds);
    touched.groupIds.push(...reverted.touched.groupIds);
    movedEventIds.push(...(reverted.movedEventIds ?? []));
  }
  return {
    undoChangeIds: order.map((member) => undoIds.get(member.id) ?? ""),
    revertedChangeIds: members.map((member) => member.id),
    touched,
    movedEventIds,
    batchId,
  };
}
