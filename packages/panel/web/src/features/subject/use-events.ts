import { useCallback, useRef, useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import type { EventPage } from "../../data/event-patches.js";
import { ALL_SUBJECTS_SCOPE, queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";

const PAGE_SIZE = 30;
const REFRESH_LIMIT = 200;
const PENDING_LIMIT = 200;

/**
 * Pending items of a scope (a subject id, `none`, or `ALL_SUBJECTS_SCOPE` for every subject), open or done. Pass
 * `enabled=false` to skip the query.
 */
export function usePendingEvents(scope: string, variant: "pending_open" | "pending_done", enabled = true) {
  const api = useApi();
  const fetcher = useCallback(async (): Promise<EventPage> => {
    const events = await api.listEvents({
      ...(scope === ALL_SUBJECTS_SCOPE ? {} : { subjectId: scope }),
      filter: variant,
      limit: PENDING_LIMIT,
    });
    return { events, hasMore: false };
  }, [api, scope, variant]);
  return useQuery(enabled ? queryKeys.events(scope, variant) : null, fetcher);
}

/**
 * The timeline of a scope, newest first, loaded in pages. Live refreshes ask for as many events as are already
 * loaded, so "Carregar mais" does not collapse when something changes. Mount it with `key={scope}`.
 */
export function useTimeline(scope: string) {
  const api = useApi();
  const cache = useCache();
  const loadedRef = useRef(PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const id = queryKeys.events(scope, "all");

  const fetcher = useCallback(async (): Promise<EventPage> => {
    const limit = Math.min(Math.max(loadedRef.current, PAGE_SIZE), REFRESH_LIMIT);
    const events = await api.listEvents({ subjectId: scope, filter: "all", limit });
    return { events, hasMore: events.length >= limit };
  }, [api, scope]);
  const query = useQuery(id, fetcher);

  const loadMore = useCallback(async () => {
    const current = cache.getState<EventPage>(id).data;
    const oldest = current?.events.at(-1);
    if (!current || !oldest) return;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const older = await api.listEvents({
        subjectId: scope,
        filter: "all",
        limit: PAGE_SIZE,
        before: oldest.at,
        beforeId: oldest.id,
      });
      const known = new Set(current.events.map((event) => event.id));
      const events = [...current.events, ...older.filter((event: PanelEvent) => !known.has(event.id))];
      loadedRef.current = events.length;
      cache.patch((patchedId, data) =>
        patchedId === id ? ({ events, hasMore: older.length >= PAGE_SIZE } satisfies EventPage) : data,
      );
    } catch {
      setLoadMoreFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }, [api, cache, id, scope]);

  return { ...query, loadMore, loadingMore, loadMoreFailed };
}
