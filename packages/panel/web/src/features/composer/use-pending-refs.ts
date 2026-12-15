import { useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import type { PendingChoice } from "./pending-choices.js";

/** Pending items one message can reference (the contract's limit). */
export const MAX_PENDING_REFS = 5;

/**
 * The pending items chosen for the message being written, with the sentence a screen reader should announce after
 * the last change. A message box keeps one of these; the chips are drawn from `refs`.
 */
export function usePendingRefs() {
  const [refs, setRefs] = useState<PendingChoice[]>([]);
  const [announcement, setAnnouncement] = useState("");

  function add(choice: PendingChoice): boolean {
    if (refs.length >= MAX_PENDING_REFS || refs.some((ref) => ref.eventId === choice.eventId)) return false;
    setRefs([...refs, choice]);
    setAnnouncement(t.composer.pendingAdded(choice.title));
    return true;
  }

  /** Adds several at once (a message box opened with items already chosen); the limit and repeats are respected. */
  function addAll(choices: readonly PendingChoice[]): number {
    const next = [...refs];
    for (const choice of choices) {
      if (next.length >= MAX_PENDING_REFS) break;
      if (!next.some((ref) => ref.eventId === choice.eventId)) next.push(choice);
    }
    const added = next.length - refs.length;
    if (added > 0) {
      setRefs(next);
      const last = next.at(-1);
      if (last) setAnnouncement(t.composer.pendingAdded(last.title));
    }
    return added;
  }

  function remove(eventId: string) {
    const gone = refs.find((ref) => ref.eventId === eventId);
    if (!gone) return;
    setRefs(refs.filter((ref) => ref.eventId !== eventId));
    setAnnouncement(t.composer.pendingRemoved(gone.title));
  }

  /** Drops the chips that do not belong to a subject (used when the message is tied to a subject). */
  function keepOnly(subjectId: string): number {
    const kept = refs.filter((ref) => ref.subjectId === subjectId);
    const dropped = refs.length - kept.length;
    if (dropped > 0) {
      setRefs(kept);
      setAnnouncement(t.composer.pendingDropped(dropped));
    }
    return dropped;
  }

  /** Puts back the items of a message that did not go, ahead of whatever was chosen meanwhile; the limit and repeats hold. */
  function restore(choices: readonly PendingChoice[]) {
    setRefs((current) => {
      const next = [...choices];
      for (const choice of current) {
        if (next.length < MAX_PENDING_REFS && !next.some((ref) => ref.eventId === choice.eventId)) {
          next.push(choice);
        }
      }
      return next.slice(0, MAX_PENDING_REFS);
    });
  }

  function clear() {
    setRefs([]);
  }

  return {
    refs,
    announcement,
    add,
    addAll,
    remove,
    keepOnly,
    clear,
    restore,
    full: refs.length >= MAX_PENDING_REFS,
  };
}
