import { NO_SUBJECT_TARGET } from "@wa-agent/contracts";
import type { ApiClient } from "../../api/client.js";
import type { ChangeView, GroupView, Subject } from "../../api/types.js";
import { queryKeys } from "../../data/keys.js";
import type { QueryCache } from "../../data/query-cache.js";

/** What the history and the notices call a subject or a folder, by id. `null` when it could not be found. */
export interface TitleLookup {
  subject(id: string | null | undefined): string | null;
  group(id: string | null | undefined): string | null;
}

export const EMPTY_TITLES: TitleLookup = { subject: () => null, group: () => null };

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** Ids a list of changes mentions, so their titles can be found before the sentences are written. */
export function referencedIds(changes: readonly ChangeView[]): { subjectIds: string[]; groupIds: string[] } {
  const subjectIds = new Set<string>();
  const groupIds = new Set<string>();
  for (const change of changes) {
    for (const id of change.subjectIds) subjectIds.add(id);
    for (const id of change.groupIds) groupIds.add(id);
    // Events taken out of every subject have no subject to look up.
    if (change.target.kind === "subject" && change.target.id !== NO_SUBJECT_TARGET) {
      subjectIds.add(change.target.id);
    }
    if (change.target.kind === "group") groupIds.add(change.target.id);
    for (const values of [change.before, change.after]) {
      const mergedInto = text(values.mergedInto);
      if (mergedInto) subjectIds.add(mergedInto);
      const groupId = text(values.groupId);
      if (groupId) groupIds.add(groupId);
    }
  }
  return { subjectIds: [...subjectIds], groupIds: [...groupIds] };
}

function fromCache(cache: QueryCache): { subjects: Map<string, string>; groups: Map<string, string> } {
  const subjects = new Map<string, string>();
  const groups = new Map<string, string>();
  for (const state of ["open", "closed"] as const) {
    for (const subject of cache.getState<Subject[]>(queryKeys.subjects(state)).data ?? []) {
      subjects.set(subject.id, subject.title);
    }
  }
  for (const state of ["active", "archived"] as const) {
    for (const group of cache.getState<GroupView[]>(queryKeys.groups(state)).data ?? []) {
      groups.set(group.id, group.title);
    }
  }
  return { subjects, groups };
}

/**
 * Finds the titles of the subjects and folders a list of changes mentions: first in what the screen already holds,
 * then one read per missing subject and one per folder state. A title that cannot be found stays `null` and the
 * sentence uses a neutral name.
 */
export async function loadTitles(
  api: ApiClient,
  cache: QueryCache,
  changes: readonly ChangeView[],
): Promise<TitleLookup> {
  const { subjectIds, groupIds } = referencedIds(changes);
  const known = fromCache(cache);

  await Promise.all(
    subjectIds
      .filter((id) => !known.subjects.has(id))
      .map(async (id) => {
        try {
          known.subjects.set(id, (await api.getSubject(id)).title);
        } catch {
          // The sentence falls back to a neutral name.
        }
      }),
  );

  if (groupIds.some((id) => !known.groups.has(id))) {
    for (const state of ["active", "archived"] as const) {
      try {
        for (const group of await api.listGroups(state)) known.groups.set(group.id, group.title);
      } catch {
        // Same fallback.
      }
    }
  }

  return {
    subject: (id) => (id ? (known.subjects.get(id) ?? null) : null),
    group: (id) => (id ? (known.groups.get(id) ?? null) : null),
  };
}
