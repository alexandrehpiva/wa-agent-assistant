import { PANEL_EVENT_LIMIT, PANEL_LIMITS } from "@wa-agent/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { useApi } from "../../data/context.js";

/** More events than one batch can move: the screen stops reading and says it cannot merge in one go. */
const MAX_EVENTS = PANEL_LIMITS.batchSteps * PANEL_LIMITS.eventsPerMove;

export type MergeEventsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; events: PanelEvent[]; incomplete: boolean };

/** Every event of a subject, newest first, read in pages. `reload` reads them again (new ones arrive checked). */
export function useMergeEvents(subjectId: string): { state: MergeEventsState; reload: () => void } {
  const api = useApi();
  const [state, setState] = useState<MergeEventsState>({ status: "loading" });
  const latest = useRef(0);

  const read = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    setState((now) => (now.status === "ready" ? now : { status: "loading" }));
    try {
      const events: PanelEvent[] = [];
      let incomplete = false;
      for (;;) {
        const oldest = events.at(-1);
        const page = await api.listEvents({
          subjectId,
          filter: "all",
          limit: PANEL_EVENT_LIMIT.max,
          ...(oldest ? { before: oldest.at, beforeId: oldest.id } : {}),
        });
        events.push(...page);
        if (page.length < PANEL_EVENT_LIMIT.max) break;
        if (events.length > MAX_EVENTS) {
          incomplete = true;
          break;
        }
      }
      if (mine === latest.current) setState({ status: "ready", events, incomplete });
    } catch {
      if (mine === latest.current) setState({ status: "error" });
    }
  }, [api, subjectId]);

  useEffect(() => {
    void read();
    return () => {
      latest.current += 1;
    };
  }, [read]);

  return { state, reload: () => void read() };
}
