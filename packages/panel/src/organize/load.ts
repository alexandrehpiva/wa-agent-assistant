import {
  ChangeTargetKind,
  type Group,
  type PanelEvent,
  PanelGroupState,
  RuleCode,
  type Subject,
  SubjectState,
} from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeData } from "../contracts/organize.js";
import { notFound, ruleViolation } from "./errors.js";

export async function requireSubject(data: OrganizeData, id: string): Promise<Subject> {
  const subject = await data.subjects.get(id);
  if (subject === null) throw notFound("subject", id);
  return subject;
}

export async function requireGroup(data: OrganizeData, id: string): Promise<Group> {
  const group = await data.groups.get(id);
  if (group === null) throw notFound("group", id);
  return group;
}

/** S-14: a merged or archived subject cannot be changed. */
export function assertLive(subject: Subject): void {
  if (subject.state === SubjectState.Merged || subject.state === SubjectState.Archived) {
    throw ruleViolation(RuleCode.SubjectNotLive, { kind: ChangeTargetKind.Subject, id: subject.id });
  }
}

/** The pending item of an event; an event without one cannot be resolved, reopened or retitled. */
export function requirePendingItem(event: PanelEvent): NonNullable<PanelEvent["pending"]> {
  if (event.pending === null) throw new ActionError("invalid_input", `event ${event.id} has no pending item`);
  return event.pending;
}

/** S-13: a subject goes only into an active folder. */
export function assertActiveGroup(group: Group): void {
  if (group.state !== PanelGroupState.Active) {
    throw ruleViolation(RuleCode.GroupArchived, { kind: ChangeTargetKind.Group, id: group.id });
  }
}
