import { PanelSubjectState, StepName } from "@wa-agent/contracts";
import type { BatchStep } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { colorName } from "../groups/group-colors.js";
import type { EntityLookup } from "../groups/titles.js";
import { createdTitles } from "./step-model.js";

const words = t.proposals.steps;

type Id = string | { ref: string };

type GroupEditInput = Extract<BatchStep, { tool: typeof StepName.GroupEdit }>["input"];

function groupEditSentence(input: GroupEditInput, name: string): string {
  switch (input.field) {
    case "title":
      return words.groupRename(name, input.value);
    case "description":
      return words.groupDescription(name);
    case "color":
      return words.groupColor(name, colorName(input.value));
    case "order":
      return words.groupOrder(name);
  }
}

/**
 * One sentence for a step of a suggestion, in the infinitive ("Mover ... para ..."): the titles come from the lookup,
 * or from the step that creates the thing when the step names it by reference. It reads the fields of the step, never
 * any text, and shows no id.
 */
export function stepSentences(steps: readonly BatchStep[], lookup: EntityLookup): string[] {
  const created = createdTitles(steps);
  const subjectName = (id: Id): string =>
    (typeof id === "string" ? lookup.subject(id)?.title : created.get(id.ref)) ?? words.unnamedSubject;
  const groupName = (id: Id): string =>
    (typeof id === "string" ? lookup.group(id)?.title : created.get(id.ref)) ?? words.unnamedFolder;

  function sentence(step: BatchStep): string {
    switch (step.tool) {
      case StepName.GroupCreate:
        return words.groupCreate(step.input.title);
      case StepName.GroupEdit:
        return groupEditSentence(step.input, groupName(step.input.groupId));
      case StepName.GroupArchive:
        return words.groupArchive(groupName(step.input.groupId));
      case StepName.SubjectCreate:
        return step.input.groupId === undefined
          ? words.subjectCreate(step.input.title)
          : words.subjectCreateIn(step.input.title, groupName(step.input.groupId));
      case StepName.SubjectRename:
        return words.subjectRename(subjectName(step.input.subjectId), step.input.title);
      case StepName.SubjectEdit:
        return step.input.field === "status"
          ? words.subjectStatus(subjectName(step.input.subjectId))
          : words.subjectDescription(subjectName(step.input.subjectId));
      case StepName.SubjectMove:
        return step.input.groupId === null
          ? words.subjectOutOfFolder(subjectName(step.input.subjectId))
          : words.subjectIntoFolder(subjectName(step.input.subjectId), groupName(step.input.groupId));
      case StepName.SubjectState:
        return step.input.state === PanelSubjectState.Closed
          ? words.subjectClose(subjectName(step.input.subjectId))
          : words.subjectReopen(subjectName(step.input.subjectId));
      case StepName.EventsMove:
        return step.input.toSubjectId === null
          ? words.eventsMoveOut(step.input.eventIds.length)
          : words.eventsMoveTo(step.input.eventIds.length, subjectName(step.input.toSubjectId));
      case StepName.PendingRename:
        return step.input.title === undefined ? words.pendingDetail : words.pendingRename(step.input.title);
      case StepName.SessionLink:
        return words.sessionLink(subjectName(step.input.subjectId));
      case StepName.SessionUnlink:
        return words.sessionUnlink(subjectName(step.input.subjectId));
      case StepName.SubjectRedirect:
        return words.merge(subjectName(step.input.fromSubjectId), subjectName(step.input.toSubjectId));
    }
  }

  return steps.map(sentence);
}
