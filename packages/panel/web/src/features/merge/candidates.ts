import type { Subject } from "../../api/types.js";

/**
 * The subjects the source can be merged into: live ones (open or closed, never a tombstone or an archived one) and not
 * the source itself. A locked destination is allowed: the owner can change what is locked.
 */
export function mergeCandidates(source: Subject, subjects: readonly Subject[], search: string): Subject[] {
  const needle = search.trim().toLocaleLowerCase();
  return subjects.filter(
    (subject) =>
      subject.id !== source.id &&
      (subject.state === "open" || subject.state === "closed") &&
      (needle === "" || subject.title.toLocaleLowerCase().includes(needle)),
  );
}
