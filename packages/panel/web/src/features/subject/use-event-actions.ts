import { useCallback, useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { eventUpdate } from "../../data/event-patches.js";
import { isEventQuery, isPendingContext, isSubjectDetail, isSubjectList } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";

const OPEN_COUNT_DELTA = { resolve: -1, reopen: 1 } as const;

/** How a resolve or reopen ended: whether it went through and the change it recorded (what undo takes). */
export interface StatusOutcome {
  ok: boolean;
  changeId: string | null;
}

/** Resolve, reopen and move, with an optimistic update that is undone when the server refuses. */
export function useEventActions() {
  const api = useApi();
  const cache = useCache();
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    cache.invalidate(
      (id) => isEventQuery(id) || isSubjectList(id) || isSubjectDetail(id) || isPendingContext(id),
    );
  }, [cache]);

  const toggle = useCallback(
    async (event: PanelEvent, action: "resolve" | "reopen"): Promise<StatusOutcome> => {
      if (!event.pending) return { ok: false, changeId: null };
      setError(null);
      const now = Date.now();
      const optimistic: PanelEvent = {
        ...event,
        pending:
          action === "resolve"
            ? { ...event.pending, status: "done", doneAt: now, doneBy: "owner" }
            : { ...event.pending, status: "open", doneAt: null, doneBy: null },
      };
      const snapshot = cache.patch(eventUpdate(optimistic, OPEN_COUNT_DELTA[action]));
      try {
        const confirmed = await (action === "resolve"
          ? api.resolveEvent(event.id)
          : api.reopenEvent(event.id));
        cache.patch(eventUpdate(confirmed.event, 0));
        return { ok: true, changeId: confirmed.changeId };
      } catch {
        cache.restore(snapshot);
        setError(action === "resolve" ? t.pending.resolveError : t.pending.reopenError);
        return { ok: false, changeId: null };
      } finally {
        refresh();
      }
    },
    [api, cache, refresh],
  );

  const move = useCallback(
    async (event: PanelEvent, subjectId: string | null) => {
      setError(null);
      try {
        await api.moveEvent(event.id, subjectId);
      } catch {
        setError(t.timeline.moveError);
      } finally {
        refresh();
      }
    },
    [api, refresh],
  );

  return {
    error,
    resolve: (event: PanelEvent) => toggle(event, "resolve"),
    reopen: (event: PanelEvent) => toggle(event, "reopen"),
    move,
  };
}
