import type { PanelEvent } from "../../api/types.js";
import { ALL_SUBJECTS_SCOPE } from "../../data/keys.js";
import { usePendingEvents } from "../subject/use-events.js";
import { useSubjects } from "../subjects/use-subjects.js";

/** One open pending item the owner can reference. */
export interface PendingChoice {
  /** Id of the event that holds the pending item: what the message references. */
  eventId: string;
  title: string;
  /** The subject the item is in, `null` when it is not in any. */
  subjectId: string | null;
  /** Title of that subject when the list is not limited to one subject and the title is known. */
  subjectTitle: string | null;
}

/** Options shown at once; the rest is reached by typing. */
export const PENDING_CHOICE_LIMIT = 30;

/**
 * The open pending items a message can reference. With a subject id, those of that subject; with `null`, those of every
 * subject, each with the title of its subject so the list can be grouped. Nothing is fetched until `enabled` (the
 * list is about to show), so a message box costs no request while the owner only types. Reusable by any message box.
 */
export function usePendingChoices(
  subjectId: string | null,
  enabled: boolean,
): {
  choices: PendingChoice[];
  loading: boolean;
  error: boolean;
} {
  const scoped = subjectId !== null;
  const pendings = usePendingEvents(subjectId ?? ALL_SUBJECTS_SCOPE, "pending_open", enabled);
  const open = useSubjects("open", enabled && !scoped);
  const closed = useSubjects("closed", enabled && !scoped);

  const titles = new Map<string, string>();
  for (const subject of [...(open.data ?? []), ...(closed.data ?? [])]) titles.set(subject.id, subject.title);

  const choices = (pendings.data?.events ?? []).flatMap((event) => choiceOf(event, scoped, titles));
  return {
    choices,
    loading: pendings.loading && !pendings.data,
    error: Boolean(pendings.error) && !pendings.data,
  };
}

function choiceOf(event: PanelEvent, scoped: boolean, titles: Map<string, string>): PendingChoice[] {
  if (event.pending?.status !== "open") return [];
  return [
    {
      eventId: event.id,
      title: event.pending.title,
      subjectId: event.subjectId,
      subjectTitle: scoped || event.subjectId === null ? null : (titles.get(event.subjectId) ?? null),
    },
  ];
}

/**
 * Choices not yet chosen whose title or subject contains `term`, ignoring case and accents. A plain substring check
 * on the structure of the list; it does not interpret the text.
 */
export function filterChoices(
  choices: readonly PendingChoice[],
  term: string,
  chosen: ReadonlySet<string>,
): PendingChoice[] {
  const needle = fold(term.trim());
  return choices.filter(
    (choice) =>
      !chosen.has(choice.eventId) &&
      (needle === "" ||
        fold(choice.title).includes(needle) ||
        fold(choice.subjectTitle ?? "").includes(needle)),
  );
}

function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/** Keeps the items of the same subject together (the first appearance of a subject fixes its place). */
export function groupBySubject(choices: readonly PendingChoice[]): PendingChoice[] {
  const order: Array<string | null> = [];
  for (const choice of choices) if (!order.includes(choice.subjectId)) order.push(choice.subjectId);
  return [...choices].sort((a, b) => order.indexOf(a.subjectId) - order.indexOf(b.subjectId));
}
