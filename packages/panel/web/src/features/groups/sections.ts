import type { GroupView, Subject } from "../../api/types.js";
import { sortGroups } from "./group-order.js";

/** The block of the list that has no folder: its key is also what the collapsed state remembers. */
export const OUTSIDE_KEY = "outside";

export interface Section {
  /** The folder id, or `OUTSIDE_KEY`. */
  key: string;
  group: GroupView | null;
  subjects: Subject[];
}

interface Input {
  subjects: readonly Subject[];
  activeGroups: readonly GroupView[];
  /** Folders to list besides the active ones, when the owner asked to see archived folders. */
  archivedGroups: readonly GroupView[];
  filter: "open" | "closed";
}

/**
 * The list in sections: each folder in its order, then the subjects outside any folder. With no folder at all the
 * result is one section without a heading (`flat`), so a panel that never used folders looks as it always did.
 * In the "closed" view a folder shows only when it has closed subjects; in "open" every active folder shows, so an
 * empty folder can still receive subjects.
 */
export function buildSections({ subjects, activeGroups, archivedGroups, filter }: Input): {
  sections: Section[];
  flat: boolean;
} {
  const folders = [...sortGroups(activeGroups), ...sortGroups(archivedGroups)];
  const bySubjects = new Map<string, Subject[]>();
  const outside: Subject[] = [];
  const known = new Set(folders.map((group) => group.id));
  for (const subject of subjects) {
    if (subject.groupId !== null && known.has(subject.groupId)) {
      bySubjects.set(subject.groupId, [...(bySubjects.get(subject.groupId) ?? []), subject]);
    } else {
      outside.push(subject);
    }
  }

  if (folders.length === 0) {
    return { sections: [{ key: OUTSIDE_KEY, group: null, subjects: outside }], flat: true };
  }

  const sections: Section[] = [];
  for (const group of folders) {
    const inside = bySubjects.get(group.id) ?? [];
    if (inside.length === 0 && filter === "closed") continue;
    sections.push({ key: group.id, group, subjects: inside });
  }
  if (outside.length > 0) sections.push({ key: OUTSIDE_KEY, group: null, subjects: outside });
  return { sections, flat: false };
}
