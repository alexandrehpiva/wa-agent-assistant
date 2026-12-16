export interface QueryState<T> {
  data: T | undefined;
  error: Error | undefined;
  /** True only while there is nothing to show yet; background refreshes keep the data on screen. */
  loading: boolean;
}

export type KeyMatcher = (id: string) => boolean;
export type Snapshot = Map<string, unknown>;

export interface QueryCache {
  getState<T>(id: string): QueryState<T>;
  /** Starts watching a query: fetches when empty or old, returns the unsubscribe. */
  observe(id: string, fetcher: () => Promise<unknown>, listener: () => void): () => void;
  refetch(id: string): void;
  /** Refetches matching queries that are on screen and forgets the ones that are not. */
  invalidate(matches: KeyMatcher): void;
  /** Applies `update` to every cached value; returns what changed so it can be undone. */
  patch(update: (id: string, data: unknown) => unknown): Snapshot;
  restore(snapshot: Snapshot): void;
}

interface Entry {
  state: QueryState<unknown>;
  fetcher: (() => Promise<unknown>) | null;
  listeners: Set<() => void>;
  token: number;
  fetchedAt: number;
  inFlight: boolean;
}

const FRESH_FOR_MS = 5000;
const IDLE: QueryState<never> = { data: undefined, error: undefined, loading: true };

export const DISABLED_QUERY: QueryState<never> = { data: undefined, error: undefined, loading: false };

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function createQueryCache(): QueryCache {
  const entries = new Map<string, Entry>();

  function entryOf(id: string): Entry {
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        state: { data: undefined, error: undefined, loading: true },
        fetcher: null,
        listeners: new Set(),
        token: 0,
        fetchedAt: 0,
        inFlight: false,
      };
      entries.set(id, entry);
    }
    return entry;
  }

  function setState(entry: Entry, state: QueryState<unknown>): void {
    entry.state = state;
    for (const listener of entry.listeners) listener();
  }

  function load(entry: Entry): void {
    const fetcher = entry.fetcher;
    if (!fetcher) return;
    entry.token += 1;
    const token = entry.token;
    entry.inFlight = true;
    fetcher().then(
      (data) => {
        if (token !== entry.token) return;
        entry.inFlight = false;
        entry.fetchedAt = Date.now();
        setState(entry, { data, error: undefined, loading: false });
      },
      (cause: unknown) => {
        if (token !== entry.token) return;
        entry.inFlight = false;
        setState(entry, { data: entry.state.data, error: toError(cause), loading: false });
      },
    );
  }

  return {
    getState<T>(id: string): QueryState<T> {
      return (entries.get(id)?.state ?? IDLE) as QueryState<T>;
    },
    observe(id, fetcher, listener) {
      const entry = entryOf(id);
      entry.fetcher = fetcher;
      entry.listeners.add(listener);
      const stale = Date.now() - entry.fetchedAt > FRESH_FOR_MS;
      if (!entry.inFlight && (entry.state.data === undefined || stale)) load(entry);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    refetch(id) {
      const entry = entries.get(id);
      if (entry) load(entry);
    },
    invalidate(matches) {
      for (const [id, entry] of entries) {
        if (!matches(id)) continue;
        if (entry.listeners.size > 0) load(entry);
        else entries.delete(id);
      }
    },
    patch(update) {
      const snapshot: Snapshot = new Map();
      for (const [id, entry] of entries) {
        const current = entry.state.data;
        if (current === undefined) continue;
        const next = update(id, current);
        if (next === current) continue;
        snapshot.set(id, current);
        setState(entry, { ...entry.state, data: next });
      }
      return snapshot;
    },
    restore(snapshot) {
      for (const [id, data] of snapshot) {
        const entry = entries.get(id);
        if (entry) setState(entry, { ...entry.state, data });
      }
    },
  };
}
