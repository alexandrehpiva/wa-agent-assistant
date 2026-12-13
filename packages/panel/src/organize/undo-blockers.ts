import type { BlockedByEntry } from "@wa-agent/contracts";
import {
  ChangeOp,
  type ChangeRecord,
  ChangeTargetKind,
  type MovedEvent,
  PanelGroupState,
  SubjectState,
} from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeData } from "../contracts/organize.js";
import { ChangeField } from "./change-fields.js";

/** Creating something is undone by archiving it, which is blocked by ANY later change that names the new thing. */
const CREATES: ReadonlySet<ChangeOp> = new Set([ChangeOp.GroupCreate, ChangeOp.SubjectCreate]);

/** The ops that write a live subject: when the subject was merged since, they cannot be taken back until it is not. */
const NEEDS_LIVE_SUBJECT: ReadonlySet<ChangeOp> = new Set([
  ChangeOp.SubjectRename,
  ChangeOp.SubjectEdit,
  ChangeOp.SubjectMove,
  ChangeOp.SubjectState,
  ChangeOp.SessionLink,
  ChangeOp.SessionUnlink,
]);

/** The refusal for a later change: it must name at least one, or the owner has nothing to undo first. */
export function undoBlocked(blockers: readonly ChangeRecord[]): ActionError {
  if (blockers.length === 0) throw new Error("undo_blocked must name the later changes that block it");
  return new ActionError("undo_blocked", "a later change depends on this one and must be undone first", {
    blockedBy: blockers.map(
      (change): BlockedByEntry => ({
        changeId: change.id,
        op: change.op,
        targetKind: change.target.kind,
        targetId: change.target.id,
      }),
    ),
  });
}

/** The events an `events_move` change moved. */
export function movedOf(change: ChangeRecord): MovedEvent[] {
  const moved = change.before.moved;
  // The step wrote this list itself (`MovedEvent[]`); a row of another op has none.
  return Array.isArray(moved) ? (moved as MovedEvent[]) : [];
}

/**
 * Spec section 6: does the later change `later` stop `change` from being undone? A change blocks when it touches the
 * same target and at least one of the same fields; for `events_move`, when it moves one of the same events (resolving
 * a pending item among them does not). A later change names a created folder or subject: any of them blocks.
 */
function blocks(change: ChangeRecord, later: ChangeRecord, eventIds: ReadonlySet<string>): boolean {
  if (CREATES.has(change.op)) return true;
  if (change.op === ChangeOp.EventsMove) {
    return later.fields.includes(ChangeField.Events) && later.affectedEventIds.some((id) => eventIds.has(id));
  }
  return (
    later.target.kind === change.target.kind &&
    later.target.id === change.target.id &&
    later.fields.some((field) => change.fields.includes(field))
  );
}

/** A `repoint` is forced by a redirect: the redirect is what the owner has to undo, so that is what is named. */
async function namedParents(
  data: OrganizeData,
  blockers: readonly ChangeRecord[],
  ignore: ReadonlySet<string>,
): Promise<ChangeRecord[]> {
  const named = new Map<string, ChangeRecord>();
  for (const change of blockers) {
    const parent = change.causedBy === null ? change : await data.changes.get(change.causedBy);
    if (parent !== null && parent.undoneBy === null && !ignore.has(parent.id)) named.set(parent.id, parent);
  }
  return [...named.values()];
}

/** The later redirects that merged a subject: they are what keeps rows about that subject from being undone. */
async function redirectsOf(
  data: OrganizeData,
  after: ChangeRecord,
  subjectId: string,
): Promise<ChangeRecord[]> {
  const later = await data.changes.later({
    after,
    target: { kind: ChangeTargetKind.Subject, id: subjectId },
  });
  return later.filter((change) => change.op === ChangeOp.SubjectRedirect);
}

/** The subjects a creation or a folder state change still holds, as the later moves that put them there. */
async function holdersOfGroup(data: OrganizeData, groupId: string): Promise<ChangeRecord[]> {
  const rows = await data.changes.list({ groupId, limit: 500, includeUndone: false });
  const live = await data.subjects.list({ groupId, limit: 500 });
  const inside = new Set(
    live.filter((s) => s.state === SubjectState.Open || s.state === SubjectState.Closed).map((s) => s.id),
  );
  return rows.filter(
    (row) =>
      (row.op === ChangeOp.SubjectMove || row.op === ChangeOp.SubjectCreate) &&
      row.after.groupId === groupId &&
      inside.has(row.target.id),
  );
}

/**
 * The later changes that must be undone before `change` can be (spec section 6), not counting those in `ignore` (the
 * rest of the set being undone together, which goes first). Rows of an `undo` and rows already undone never block: an
 * undone change and the undo that reverted it cancel out.
 */
export async function blockersOf(
  data: OrganizeData,
  change: ChangeRecord,
  ignore: ReadonlySet<string>,
): Promise<ChangeRecord[]> {
  const eventIds = new Set(change.op === ChangeOp.EventsMove ? movedOf(change).map((m) => m.eventId) : []);
  const later = await data.changes.later({
    after: change,
    target: change.target,
    ...(eventIds.size > 0 ? { eventIds: [...eventIds] } : {}),
  });
  const found = later.filter((row) => !ignore.has(row.id) && blocks(change, row, eventIds));

  if (change.target.kind === ChangeTargetKind.Subject && NEEDS_LIVE_SUBJECT.has(change.op)) {
    const subject = await data.subjects.get(change.target.id);
    if (subject?.state === SubjectState.Merged) {
      found.push(...later.filter((row) => row.op === ChangeOp.SubjectRedirect && !ignore.has(row.id)));
    }
  }
  if (change.op === ChangeOp.EventsMove) {
    for (const sourceId of new Set(
      movedOf(change).flatMap((m) => (m.subjectId === null ? [] : [m.subjectId])),
    )) {
      const source = await data.subjects.get(sourceId);
      if (source?.state === SubjectState.Merged) {
        const redirects = await redirectsOf(data, change, sourceId);
        found.push(...redirects.filter((row) => !ignore.has(row.id)));
      }
    }
  }
  const groupBecomesEmpty =
    change.target.kind === ChangeTargetKind.Group &&
    (change.op === ChangeOp.GroupCreate ||
      (change.op === ChangeOp.GroupEdit &&
        change.fields.includes(ChangeField.State) &&
        change.before[ChangeField.State] === PanelGroupState.Archived));
  if (groupBecomesEmpty) {
    const holders = await holdersOfGroup(data, change.target.id);
    found.push(...holders.filter((row) => !ignore.has(row.id)));
  }
  return namedParents(
    data,
    found.filter((row) => !ignore.has(row.id)),
    ignore,
  );
}
