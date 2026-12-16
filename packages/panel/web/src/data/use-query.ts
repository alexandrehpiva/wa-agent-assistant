import { useCallback, useRef, useSyncExternalStore } from "react";
import { useCache } from "./context.js";
import { DISABLED_QUERY, type QueryState } from "./query-cache.js";

const noopUnsubscribe = () => undefined;

/** Reads a cached query by id; `null` disables it. The fetcher may change between renders. */
export function useQuery<T>(id: string | null, fetcher: () => Promise<T>): QueryState<T> {
  const cache = useCache();
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const subscribe = useCallback(
    (listener: () => void) =>
      id === null ? noopUnsubscribe : cache.observe(id, () => fetcherRef.current(), listener),
    [cache, id],
  );
  const getSnapshot = useCallback(
    () => (id === null ? (DISABLED_QUERY as QueryState<T>) : cache.getState<T>(id)),
    [cache, id],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}
