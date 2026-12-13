import { ChangeOp, ChangeTargetKind, NO_SUBJECT_TARGET, PanelSubjectState } from "@wa-agent/contracts";
import type { ChangeView } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { colorName, isGroupColor } from "./group-colors.js";
import type { TitleLookup } from "./titles.js";

const words = t.organization.changes;

/**
 * Sentences for the history and the undo notice. They read the stored field names of `before` and `after` (the
 * fields a change touched, named like the stored subject or folder) and never any message text.
 */

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function subjectName(change: ChangeView, titles: TitleLookup): string {
  return titles.subject(change.target.id) ?? text(change.after.title) ?? words.unnamedSubject;
}

function groupName(change: ChangeView, titles: TitleLookup): string {
  return titles.group(change.target.id) ?? text(change.after.title) ?? words.unnamedFolder;
}

function describeGroupEdit(change: ChangeView, titles: TitleLookup): string {
  const name = groupName(change, titles);
  const [field] = change.fields;
  switch (field) {
    case "title":
      return words.groupRename(
        text(change.before.title) ?? words.unnamedFolder,
        text(change.after.title) ?? name,
      );
    case "description":
      return words.groupDescription(name);
    case "color":
      return words.groupColor(name);
    case "order":
      return words.groupOrder(name);
    case "locked":
      return change.after.locked === true ? words.groupLock(name) : words.groupUnlock(name);
    case "state":
      return change.after.state === "archived" ? words.groupArchive(name) : words.groupReactivate(name);
    default:
      return words.other;
  }
}

function describeSubjectEdit(change: ChangeView, titles: TitleLookup): string {
  const name = subjectName(change, titles);
  if (change.fields.includes("locked")) {
    return change.after.locked === true ? words.subjectLock(name) : words.subjectUnlock(name);
  }
  return change.fields.includes("description") ? words.subjectDescription(name) : words.subjectStatus(name);
}

/** One sentence, without the author: "criou a pasta “Projeto Atlas”". */
export function describeChange(change: ChangeView, titles: TitleLookup): string {
  switch (change.op) {
    case ChangeOp.GroupCreate:
      return words.groupCreate(groupName(change, titles));
    case ChangeOp.GroupEdit:
      return describeGroupEdit(change, titles);
    case ChangeOp.GroupArchive:
      return words.groupArchive(groupName(change, titles));
    case ChangeOp.SubjectCreate:
      return words.subjectCreate(subjectName(change, titles));
    case ChangeOp.SubjectRename:
      return words.subjectRename(
        text(change.before.title) ?? words.unnamedSubject,
        text(change.after.title) ?? subjectName(change, titles),
      );
    case ChangeOp.SubjectEdit:
      return describeSubjectEdit(change, titles);
    case ChangeOp.SubjectMove: {
      const name = subjectName(change, titles);
      const groupId = text(change.after.groupId);
      return groupId === null
        ? words.subjectOutOfFolder(name)
        : words.subjectIntoFolder(name, titles.group(groupId) ?? words.unnamedFolder);
    }
    case ChangeOp.SubjectState: {
      const name = subjectName(change, titles);
      return change.after.state === PanelSubjectState.Closed
        ? words.subjectClose(name)
        : words.subjectReopen(name);
    }
    case ChangeOp.EventsMove:
      return change.target.id === NO_SUBJECT_TARGET
        ? words.eventsMoveOut(change.affectedEventCount)
        : words.eventsMoveTo(
            change.affectedEventCount,
            titles.subject(change.target.id) ?? words.unnamedSubject,
          );
    case ChangeOp.PendingRename:
      // A change that wrote only the detail is not a rename. Rows from before the detail list the title.
      return change.fields.includes("pendingDetail") && !change.fields.includes("pendingTitle")
        ? words.pendingDetail
        : words.pendingRename;
    case ChangeOp.PendingResolve:
      return words.pendingResolve;
    case ChangeOp.PendingReopen:
      return words.pendingReopen;
    case ChangeOp.SessionLink:
      return words.sessionLink(subjectName(change, titles));
    case ChangeOp.SessionUnlink:
      return words.sessionUnlink(subjectName(change, titles));
    case ChangeOp.SubjectRedirect: {
      const to = text(change.after.mergedInto);
      return to === null
        ? words.mergeUnknown
        : words.merge(subjectName(change, titles), titles.subject(to) ?? words.unnamedSubject);
    }
    case ChangeOp.Repoint:
      return words.repoint;
    case ChangeOp.Undo:
      return words.undo;
    default:
      return words.other;
  }
}

/** One sentence for all the changes of a notice: a merge is named as such, a lone change is described, the rest is counted. */
export function describeBatch(changes: readonly ChangeView[], titles: TitleLookup): string {
  const merge = changes.find((change) => change.op === ChangeOp.SubjectRedirect);
  if (merge) return describeChange(merge, titles);
  const [first] = changes;
  if (!first) return words.other;
  return changes.length === 1 ? describeChange(first, titles) : words.several(changes.length);
}

export interface DiffLine {
  field: string;
  label: string;
  before: string;
  after: string;
}

const FIELD_LABELS: Readonly<Record<string, string>> = t.organization.history.fields;
const STATE_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> =
  t.organization.history.stateValues;

function formatValue(change: ChangeView, field: string, value: unknown, titles: TitleLookup): string {
  const history = t.organization.history;
  if (value === null || value === undefined || value === "") return history.emptyValue;
  if (typeof value === "boolean") return value ? history.yes : history.no;
  if (field === "groupId" && typeof value === "string") return titles.group(value) ?? words.unnamedFolder;
  if (field === "mergedInto" && typeof value === "string")
    return titles.subject(value) ?? words.unnamedSubject;
  if (field === "state" && typeof value === "string") {
    return STATE_VALUES[change.target.kind]?.[value] ?? history.emptyValue;
  }
  if (field === "color")
    return typeof value === "string" && isGroupColor(value) ? colorName(value) : history.emptyValue;
  return typeof value === "string" ? value : history.emptyValue;
}

/**
 * Before and after of each field the change touched, for the fields the screen has a name for. The position of a
 * folder has none: a number means nothing to the owner, and the sentence already says it changed.
 */
export function changeDiffs(change: ChangeView, titles: TitleLookup): DiffLine[] {
  if (change.target.kind === ChangeTargetKind.Event) return [];
  return change.fields
    .filter((field) => field in FIELD_LABELS)
    .map((field) => ({
      field,
      label: FIELD_LABELS[field] ?? field,
      before: formatValue(change, field, change.before[field], titles),
      after: formatValue(change, field, change.after[field], titles),
    }))
    .filter((line) => line.before !== line.after);
}
