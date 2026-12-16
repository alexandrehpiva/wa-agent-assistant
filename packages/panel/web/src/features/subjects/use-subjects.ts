import { useCallback } from "react";
import type { Subject } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import type { EventPage } from "../../data/event-patches.js";
import { NO_SUBJECT_SCOPE, queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";

const SUBJECT_LIMIT = 200;
export const UNPLACED_COUNT_LIMIT = 100;

/** Subjects of one state, newest activity first. */
export function useSubjects(state: "open" | "closed", enabled = true) {
  const api = useApi();
  const fetcher = useCallback(async () => {
    const subjects = await api.listSubjects(state, SUBJECT_LIMIT);
    return [...subjects].sort((a: Subject, b: Subject) => b.lastActivityAt - a.lastActivityAt);
  }, [api, state]);
  return useQuery(enabled ? queryKeys.subjects(state) : null, fetcher);
}

export function useSubject(id: string) {
  const api = useApi();
  const fetcher = useCallback(() => api.getSubject(id), [api, id]);
  return useQuery(queryKeys.subject(id), fetcher);
}

/** How many events are still outside any subject (capped, the list only needs a rough number). */
export function useUnplacedCount() {
  const api = useApi();
  const fetcher = useCallback(async (): Promise<EventPage> => {
    const events = await api.listEvents({
      subjectId: NO_SUBJECT_SCOPE,
      filter: "all",
      limit: UNPLACED_COUNT_LIMIT,
    });
    return { events, hasMore: events.length >= UNPLACED_COUNT_LIMIT };
  }, [api]);
  return useQuery(queryKeys.events(NO_SUBJECT_SCOPE, "count"), fetcher);
}
