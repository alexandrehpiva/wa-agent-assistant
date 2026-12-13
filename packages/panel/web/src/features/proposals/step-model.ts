import { StepName } from "@wa-agent/contracts";
import type { BatchStep } from "../../api/types.js";
import type { EntityLookup } from "../groups/titles.js";

/** An id a step names: a real one, or `{ ref }` to what an earlier step of the same proposal creates. */
type Id = string | { ref: string };

interface Mention {
  kind: "subject" | "group";
  id: Id;
}

const subject = (id: Id): Mention => ({ kind: "subject", id });
const group = (id: Id): Mention => ({ kind: "group", id });

/** The subjects and folders a step names, by the field that names them (not by reading any text). */
function mentions(step: BatchStep): Mention[] {
  switch (step.tool) {
    case StepName.GroupCreate:
    case StepName.PendingRename:
      return [];
    case StepName.GroupEdit:
    case StepName.GroupArchive:
      return [group(step.input.groupId)];
    case StepName.SubjectCreate:
      return step.input.groupId === undefined ? [] : [group(step.input.groupId)];
    case StepName.SubjectMove:
      return step.input.groupId === null
        ? [subject(step.input.subjectId)]
        : [subject(step.input.subjectId), group(step.input.groupId)];
    case StepName.SubjectRename:
    case StepName.SubjectEdit:
    case StepName.SubjectState:
    case StepName.SessionLink:
    case StepName.SessionUnlink:
      return [subject(step.input.subjectId)];
    case StepName.EventsMove:
      return step.input.toSubjectId === null ? [] : [subject(step.input.toSubjectId)];
    case StepName.SubjectRedirect:
      return [subject(step.input.fromSubjectId), subject(step.input.toSubjectId)];
  }
}

/** The real ids (no references) the steps name, so their titles and locks can be looked up. */
export function idsOfSteps(steps: readonly BatchStep[]): { subjectIds: string[]; groupIds: string[] } {
  const subjectIds = new Set<string>();
  const groupIds = new Set<string>();
  for (const step of steps) {
    for (const mention of mentions(step)) {
      if (typeof mention.id !== "string") continue;
      (mention.kind === "subject" ? subjectIds : groupIds).add(mention.id);
    }
  }
  return { subjectIds: [...subjectIds], groupIds: [...groupIds] };
}

const aliasesUsedBy = (step: BatchStep): string[] =>
  mentions(step).flatMap((mention) => (typeof mention.id === "string" ? [] : [mention.id.ref]));

/**
 * The steps that cannot apply once the given ones are left out: those that point at what a left-out step creates
 * (directly or through another step that is itself left out).
 */
export function stepsLostWith(steps: readonly BatchStep[], left: ReadonlySet<number>): Set<number> {
  const lost = new Set<number>();
  let grew = true;
  while (grew) {
    grew = false;
    const gone = new Set<string>();
    steps.forEach((step, index) => {
      if ((left.has(index) || lost.has(index)) && step.as) gone.add(step.as);
    });
    steps.forEach((step, index) => {
      if (left.has(index) || lost.has(index)) return;
      if (aliasesUsedBy(step).some((alias) => gone.has(alias))) {
        lost.add(index);
        grew = true;
      }
    });
  }
  return lost;
}

/** The title a step gives to what it creates, by alias, so a later step can name it. */
export function createdTitles(steps: readonly BatchStep[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const step of steps) {
    if (!step.as) continue;
    if (step.tool === StepName.GroupCreate || step.tool === StepName.SubjectCreate) {
      titles.set(step.as, step.input.title);
    }
  }
  return titles;
}

/** True when the step touches a subject or a folder the owner locked (the owner may still apply it). */
export function touchesLocked(step: BatchStep, lookup: EntityLookup): boolean {
  return mentions(step).some((mention) => {
    if (typeof mention.id !== "string") return false;
    const info = mention.kind === "subject" ? lookup.subject(mention.id) : lookup.group(mention.id);
    if (info?.locked) return true;
    // A subject moved out of a locked folder touches that folder too.
    return mention.kind === "subject" && step.tool === StepName.SubjectMove
      ? (lookup.group(info?.groupId)?.locked ?? false)
      : false;
  });
}
