/**
 * What undoing each kind of change does. A change is taken back by an operation, not by overwriting the target with a
 * snapshot, so that what other writers did meanwhile to other fields (a session linked by the classifier, say) stays.
 * Every function runs inside the transaction of the undo, after the dependency rule said the change may go.
 */
import {
  ChangeOp,
  type ChangeRecord,
  ChangeTargetKind,
  type OrganizeActor,
  PanelGroupState,
  type PendingStatus,
  RuleCode,
  type SessionRef,
  SubjectState,
} from "../contracts/domain.js";
import type { GroupPatch, OrganizeData, SubjectPatch } from "../contracts/organize.js";
import { mergeSessions } from "../contracts/sessions.js";
import { ChangeField } from "./change-fields.js";
import { noChange, notFound, ruleViolation } from "./errors.js";
import { storedActorOf } from "./guards.js";
import { assertActiveGroup, assertLive, requireGroup, requireSubject } from "./load.js";
import type { Touched } from "./types.js";
import { movedOf } from "./undo-blockers.js";

export interface UndoEnv {
  actor: OrganizeActor;
  reason: string | null;
  now: () => number;
}

/** What one revert did: the fields it wrote, with the values before and after, and what it touched. */
export interface Reverted {
  fields: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  touched: Touched;
  movedEventIds?: string[];
}

export type Reverter = (data: OrganizeData, env: UndoEnv, change: ChangeRecord) => Promise<Reverted>;

const subjectTouched = (...subjectIds: string[]): Touched => ({ subjectIds, groupIds: [] });
const groupTouched = (...groupIds: string[]): Touched => ({ subjectIds: [], groupIds });

/** The value a field had before the change. The rows were written by the steps of this server, so the type holds. */
function beforeValue<T>(change: ChangeRecord, field: string): T {
  return change.before[field] as T;
}

/** The author of the title the change replaced, which rides along in the row; left alone when a row has none. */
const titleByBefore = (change: ChangeRecord): { titleBy?: OrganizeActor } => {
  const by = beforeValue<OrganizeActor | undefined>(change, ChangeField.TitleBy);
  return by === undefined ? {} : { titleBy: by };
};

async function assertGroupEmpty(data: OrganizeData, groupId: string): Promise<void> {
  if ((await data.groups.liveSubjectCount(groupId)) > 0) {
    throw ruleViolation(RuleCode.GroupNotEmpty, { kind: ChangeTargetKind.Group, id: groupId });
  }
}

function groupPatchFor(change: ChangeRecord, field: string): GroupPatch {
  switch (field) {
    case ChangeField.Title:
      return { title: beforeValue<string>(change, ChangeField.Title), ...titleByBefore(change) };
    case ChangeField.Description:
      return { description: beforeValue<string | null>(change, ChangeField.Description) };
    case ChangeField.Color:
      return { color: beforeValue<GroupPatch["color"]>(change, ChangeField.Color) };
    case ChangeField.Order:
      return { order: beforeValue<number>(change, ChangeField.Order) };
    case ChangeField.Locked:
      return { locked: beforeValue<boolean>(change, ChangeField.Locked) };
    case ChangeField.State:
      return { state: beforeValue<GroupPatch["state"]>(change, ChangeField.State) };
    default:
      throw new Error(`a folder edit with the unknown field ${field}`);
  }
}

const revertGroupEdit: Reverter = async (data, env, change) => {
  const field = change.fields[0] ?? "";
  const group = await requireGroup(data, change.target.id);
  const patch = groupPatchFor(change, field);
  // Archiving again (undoing a reactivation) is S-12: only a folder with no subjects.
  if (patch.state === PanelGroupState.Archived) await assertGroupEmpty(data, group.id);
  const updated = await data.groups.update(group.id, patch, env.now());
  return {
    fields: [field],
    before: { [field]: group[field as keyof typeof group] },
    after: { [field]: updated[field as keyof typeof updated] },
    touched: groupTouched(group.id),
  };
};

const revertGroupCreate: Reverter = async (data, env, change) => {
  const group = await requireGroup(data, change.target.id);
  if (group.state === PanelGroupState.Archived) throw noChange(ChangeTargetKind.Group, group.id);
  await assertGroupEmpty(data, group.id);
  await data.groups.update(group.id, { state: PanelGroupState.Archived }, env.now());
  return {
    fields: [ChangeField.State],
    before: { state: PanelGroupState.Active },
    after: { state: PanelGroupState.Archived },
    touched: groupTouched(group.id),
  };
};

const revertGroupArchive: Reverter = async (data, env, change) => {
  const group = await requireGroup(data, change.target.id);
  if (group.state === PanelGroupState.Active) throw noChange(ChangeTargetKind.Group, group.id);
  await data.groups.update(group.id, { state: PanelGroupState.Active }, env.now());
  return {
    fields: [ChangeField.State],
    before: { state: PanelGroupState.Archived },
    after: { state: PanelGroupState.Active },
    touched: groupTouched(group.id),
  };
};

const revertSubjectCreate: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  if (subject.state === SubjectState.Archived) throw noChange(ChangeTargetKind.Subject, subject.id);
  assertLive(subject);
  // A subject that holds events stays: they moved in or arrived by themselves (a change that moved them in would
  // already have blocked this, naming it), so no later change is left to name. The rule that says it is the one of a
  // subject that cannot lose its place while it has events (S-03).
  if ((await data.events.countBySubject(subject.id)) > 0) {
    throw ruleViolation(RuleCode.TombstoneNotEmpty, { kind: ChangeTargetKind.Subject, id: subject.id });
  }
  await data.subjects.update(subject.id, { state: SubjectState.Archived }, env.now());
  return {
    fields: [ChangeField.State],
    before: { state: subject.state },
    after: { state: SubjectState.Archived },
    touched: { subjectIds: [subject.id], groupIds: subject.groupId === null ? [] : [subject.groupId] },
  };
};

const revertSubjectRename: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  assertLive(subject);
  const title = beforeValue<string>(change, ChangeField.Title);
  await data.subjects.update(subject.id, { title, ...titleByBefore(change) }, env.now());
  return {
    fields: [ChangeField.Title],
    before: { title: subject.title },
    after: { title },
    touched: subjectTouched(subject.id),
  };
};

const revertSubjectEdit: Reverter = async (data, env, change) => {
  const field = change.fields[0] ?? "";
  const subject = await requireSubject(data, change.target.id);
  // The owner's lock is a `subject_edit` of `locked`: taking it back does not need a live subject.
  if (field !== ChangeField.Locked) assertLive(subject);
  const value = beforeValue<unknown>(change, field);
  const patch: SubjectPatch =
    field === ChangeField.Status
      ? { status: value as string }
      : field === ChangeField.Description
        ? { description: value as string | null }
        : { locked: value as boolean };
  await data.subjects.update(subject.id, patch, env.now());
  return {
    fields: [field],
    before: { [field]: subject[field as keyof typeof subject] },
    after: { [field]: value },
    touched: subjectTouched(subject.id),
  };
};

const revertSubjectMove: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  assertLive(subject);
  const groupId = beforeValue<string | null>(change, ChangeField.GroupId);
  if (groupId !== null) {
    assertActiveGroup(await requireGroup(data, groupId));
    // The decision rests on a folder this write does not touch: a concurrent archive or lock must conflict (S-12, S-13).
    await data.guards.touchGroup(groupId);
  }
  if (subject.groupId !== null) await data.guards.touchGroup(subject.groupId);
  await data.subjects.update(subject.id, { groupId }, env.now());
  return {
    fields: [ChangeField.GroupId],
    before: { groupId: subject.groupId },
    after: { groupId },
    touched: {
      subjectIds: [subject.id],
      groupIds: [subject.groupId, groupId].filter((id): id is string => id !== null),
    },
  };
};

const revertSubjectState: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  assertLive(subject);
  const state = beforeValue<SubjectPatch["state"]>(change, ChangeField.State);
  await data.subjects.update(subject.id, { state }, env.now());
  return {
    fields: [ChangeField.State],
    before: { state: subject.state },
    after: { state },
    touched: subjectTouched(subject.id),
  };
};

const revertEventsMove: Reverter = async (data, env, change) => {
  const moved = movedOf(change);
  const found = new Map((await data.events.getMany(moved.map((m) => m.eventId))).map((e) => [e.id, e]));
  const returning = moved.filter((m) => {
    const event = found.get(m.eventId);
    if (event === undefined) throw notFound("event", m.eventId);
    return event.subjectId !== m.subjectId;
  });
  if (returning.length === 0) throw noChange(change.target.kind, change.target.id);

  const homes = new Set(returning.flatMap((m) => (m.subjectId === null ? [] : [m.subjectId])));
  for (const home of await data.subjects.getMany([...homes])) assertLive(home);
  const holders = new Set(
    returning.flatMap((m) => {
      const holder = found.get(m.eventId)?.subjectId ?? null;
      return holder === null ? [] : [holder];
    }),
  );
  const at = env.now();
  await data.events.move(
    returning.map((m) => ({ id: m.eventId, subjectId: m.subjectId, movedFrom: m.movedFrom })),
  );
  for (const holder of holders) await data.subjects.refresh(holder, at, null);
  for (const home of homes) {
    const newest = Math.max(
      ...returning.filter((m) => m.subjectId === home).map((m) => found.get(m.eventId)?.at ?? 0),
    );
    await data.subjects.refresh(home, at, newest);
  }
  return {
    fields: [ChangeField.Events],
    // As the spec says, an undo swaps the two sides of the change it reverts.
    before: change.after,
    after: change.before,
    touched: subjectTouched(...new Set([...holders, ...homes])),
    movedEventIds: returning.map((m) => m.eventId),
  };
};

const revertPendingRename: Reverter = async (data, env, change) => {
  const event = await data.events.get(change.target.id);
  if (event === null || event.pending === null) throw notFound("event", change.target.id);
  if (event.subjectId !== null) await data.guards.touchSubject(event.subjectId);
  const fields: string[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  // A row written before the detail existed lists only the title; a row of a detail-only change lists only the detail.
  if (change.fields.includes(ChangeField.PendingTitle)) {
    const title = beforeValue<string>(change, ChangeField.PendingTitle);
    await data.events.setPendingTitle(
      event.id,
      title,
      beforeValue<OrganizeActor | undefined>(change, ChangeField.TitleBy) ?? env.actor,
    );
    fields.push(ChangeField.PendingTitle);
    before.pendingTitle = event.pending.title;
    after.pendingTitle = title;
  }
  if (change.fields.includes(ChangeField.PendingDetail)) {
    const detail = beforeValue<string | null>(change, ChangeField.PendingDetail);
    const by = beforeValue<OrganizeActor | null>(change, ChangeField.DetailBy);
    await data.events.setPendingDetail(event.id, detail, detail === null ? null : (by ?? env.actor));
    fields.push(ChangeField.PendingDetail);
    before.pendingDetail = event.pending.detail ?? null;
    after.pendingDetail = detail;
  }
  return {
    fields,
    before,
    after,
    touched: event.subjectId === null ? subjectTouched() : subjectTouched(event.subjectId),
  };
};

/** Resolving or reopening is taken back to the state it left, with the time and author of the resolution it had. */
const revertPendingStatus: Reverter = async (data, env, change) => {
  const event = await data.events.get(change.target.id);
  if (event === null || event.pending === null) throw notFound("event", change.target.id);
  const status = beforeValue<PendingStatus>(change, ChangeField.PendingStatus);
  if (event.pending.status === status) throw noChange(ChangeTargetKind.Event, event.id);
  const doneAt = beforeValue<number | null>(change, ChangeField.DoneAt);
  const doneBy = beforeValue<"owner" | "agent" | "classifier" | null>(change, ChangeField.DoneBy);
  const at = env.now();
  await data.events.setPendingStatus(event.id, status, doneBy ?? storedActorOf(env.actor), doneAt ?? at);
  if (event.subjectId !== null) await data.subjects.refresh(event.subjectId, at, null);
  return {
    fields: [ChangeField.PendingStatus],
    before: { pendingStatus: event.pending.status },
    after: { pendingStatus: status },
    touched: event.subjectId === null ? subjectTouched() : subjectTouched(event.subjectId),
  };
};

function sessionsOf(record: Record<string, unknown>): SessionRef[] {
  return (record.sessions as SessionRef[] | undefined) ?? [];
}

/** Takes the linked code away again (and gives a name back that the link had filled in); other sessions stay. */
const revertSessionLink: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  assertLive(subject);
  const was = new Map(sessionsOf(change.before).map((s) => [s.code, s]));
  const sessions = subject.sessions.flatMap((session) => {
    const previous = was.get(session.code);
    if (previous === undefined)
      return sessionsOf(change.after).some((s) => s.code === session.code) ? [] : [session];
    return [{ ...session, name: previous.name }];
  });
  await data.subjects.update(subject.id, { sessions }, env.now());
  return {
    fields: [ChangeField.Sessions],
    before: { sessions: subject.sessions },
    after: { sessions },
    touched: subjectTouched(subject.id),
  };
};

/** Links the removed code again, with the name it had. */
const revertSessionUnlink: Reverter = async (data, env, change) => {
  const subject = await requireSubject(data, change.target.id);
  assertLive(subject);
  const keptCodes = new Set(sessionsOf(change.after).map((s) => s.code));
  const removed = sessionsOf(change.before).filter((s) => !keptCodes.has(s.code));
  const sessions = mergeSessions(subject.sessions, removed);
  await data.subjects.update(subject.id, { sessions }, env.now());
  return {
    fields: [ChangeField.Sessions],
    before: { sessions: subject.sessions },
    after: { sessions },
    touched: subjectTouched(subject.id),
  };
};

/** The source is an ordinary subject again, and empty: what S-03 required of it. */
const revertSubjectRedirect: Reverter = async (data, env, change) => {
  const source = await requireSubject(data, change.target.id);
  if (source.state !== SubjectState.Merged) throw noChange(ChangeTargetKind.Subject, source.id);
  const state = beforeValue<SubjectPatch["state"]>(change, ChangeField.State);
  // The tombstone kept its folder, and archiving the folder did not count it (S-12). A live subject may not return into
  // an archived folder (S-13): the owner reactivates the folder first. A concurrent archive of it must conflict.
  if (source.groupId !== null) {
    assertActiveGroup(await requireGroup(data, source.groupId));
    await data.guards.touchGroup(source.groupId);
  }
  await data.subjects.update(source.id, { state, mergedInto: null }, env.now());
  return {
    fields: [ChangeField.State, ChangeField.MergedInto],
    before: { state: source.state, mergedInto: source.mergedInto },
    after: { state, mergedInto: null },
    touched: {
      subjectIds: change.subjectIds,
      groupIds: source.groupId === null ? [] : [source.groupId],
    },
  };
};

/** A tombstone that was re-pointed goes back to the destination it had (the redirect that forced it is undone next). */
const revertRepoint: Reverter = async (data, env, change) => {
  const tombstone = await requireSubject(data, change.target.id);
  const mergedInto = beforeValue<string>(change, ChangeField.MergedInto);
  await data.subjects.update(tombstone.id, { mergedInto }, env.now());
  return {
    fields: [ChangeField.MergedInto],
    before: { mergedInto: tombstone.mergedInto },
    after: { mergedInto },
    touched: subjectTouched(tombstone.id),
  };
};

export const REVERTERS: Partial<Record<ChangeOp, Reverter>> = {
  [ChangeOp.GroupCreate]: revertGroupCreate,
  [ChangeOp.GroupEdit]: revertGroupEdit,
  [ChangeOp.GroupArchive]: revertGroupArchive,
  [ChangeOp.SubjectCreate]: revertSubjectCreate,
  [ChangeOp.SubjectRename]: revertSubjectRename,
  [ChangeOp.SubjectEdit]: revertSubjectEdit,
  [ChangeOp.SubjectMove]: revertSubjectMove,
  [ChangeOp.SubjectState]: revertSubjectState,
  [ChangeOp.EventsMove]: revertEventsMove,
  [ChangeOp.PendingRename]: revertPendingRename,
  [ChangeOp.PendingResolve]: revertPendingStatus,
  [ChangeOp.PendingReopen]: revertPendingStatus,
  [ChangeOp.SessionLink]: revertSessionLink,
  [ChangeOp.SessionUnlink]: revertSessionUnlink,
  [ChangeOp.SubjectRedirect]: revertSubjectRedirect,
  [ChangeOp.Repoint]: revertRepoint,
};
