import type { PanelEvent } from "../../api/types.js";
import type { PendingChoice } from "../composer/pending-choices.js";

/** The reference the chat attaches for a pending item the screen already holds. */
export function choiceOf(event: PanelEvent, subject: { id: string; title: string } | null): PendingChoice {
  return {
    eventId: event.id,
    title: event.pending?.title ?? event.summary,
    subjectId: subject?.id ?? event.subjectId,
    subjectTitle: subject?.title ?? null,
  };
}
