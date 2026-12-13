import { useCallback, useEffect, useState } from "react";
import type { UndoTarget } from "../../api/client.js";
import type { ChangeView, UndoPreview } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { EMPTY_TITLES, loadTitles, type TitleLookup } from "./titles.js";

export const HISTORY_PAGE = 50;

export type HistoryScope =
  | { kind: "subject"; id: string }
  | { kind: "group"; id: string }
  /** Every change of one set of changes made together (the batch id). */
  | { kind: "batch"; id: string };

/** The newest changes touching a subject or a folder, undone ones included. */
export function useChanges(scope: HistoryScope, limit: number) {
  const api = useApi();
  const fetcher = useCallback(
    () =>
      api.listChanges({
        ...(scope.kind === "subject"
          ? { subjectId: scope.id }
          : scope.kind === "group"
            ? { groupId: scope.id }
            : { batchId: scope.id }),
        limit,
        includeUndone: true,
      }),
    [api, scope.kind, scope.id, limit],
  );
  return useQuery(queryKeys.changes(`${scope.kind}:${scope.id}:${limit}`), fetcher);
}

export const undoTargetKey = (target: UndoTarget): string =>
  "batchId" in target ? `batch:${target.batchId}` : `change:${target.changeId}`;

/** What undoing a change (or its whole batch) would do now. `null` leaves the query alone. */
export function useUndoPreview(target: UndoTarget | null) {
  const api = useApi();
  return useQuery<UndoPreview>(target ? queryKeys.undoPreview(undoTargetKey(target)) : null, () =>
    target ? api.previewUndo(target) : Promise.reject(new Error("no undo target")),
  );
}

/** Titles for the sentences of a list of changes, found once the list is known. */
export function useTitles(changes: readonly ChangeView[] | undefined): TitleLookup {
  const api = useApi();
  const cache = useCache();
  const [titles, setTitles] = useState<TitleLookup>(EMPTY_TITLES);

  useEffect(() => {
    if (!changes || changes.length === 0) return;
    let current = true;
    void loadTitles(api, cache, changes).then((found) => {
      if (current) setTitles(found);
    });
    return () => {
      current = false;
    };
  }, [api, cache, changes]);

  return titles;
}

const NO_CHANGES: readonly ChangeView[] = [];

/**
 * Changes read by id: the ones that block an undo but are not on the list being shown (a set of changes made
 * together reaches into other subjects, so its blockers need not be in this history). Asked for once per id.
 */
export function useChangesById(ids: readonly string[]): { changes: readonly ChangeView[]; loading: boolean } {
  const api = useApi();
  const key = ids.join("|");
  const [found, setFound] = useState<{ key: string; changes: readonly ChangeView[] }>({
    key: "",
    changes: NO_CHANGES,
  });

  useEffect(() => {
    if (key === "") return;
    let current = true;
    void Promise.all(
      key.split("|").map(async (id) => {
        try {
          return await api.listChanges({ changeId: id, includeUndone: true, limit: 1 });
        } catch {
          return [];
        }
      }),
    ).then((lists) => {
      if (current) setFound({ key, changes: lists.flat() });
    });
    return () => {
      current = false;
    };
  }, [api, key]);

  return key === ""
    ? { changes: NO_CHANGES, loading: false }
    : { changes: found.changes, loading: found.key !== key };
}
