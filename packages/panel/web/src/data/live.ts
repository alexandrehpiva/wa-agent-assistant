import { useEffect, useState } from "react";
import type { Change } from "../api/types.js";
import type { LiveStatus } from "./context.js";
import { isEventQuery, isSubjectDetail, isSubjectList, isViewList, queryKeys } from "./keys.js";
import type { KeyMatcher, QueryCache } from "./query-cache.js";

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

const STREAM_URL = "/api/stream";
const CHANGE_EVENT = "change";
const EVENT_SOURCE_CLOSED = 2;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15_000;

const CHANGE_TYPES = ["subject", "event", "view", "ingest"] as const;

export function parseChange(raw: unknown): Change | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const type = (value as { type?: unknown }).type;
  return CHANGE_TYPES.some((known) => known === type) ? (value as Change) : null;
}

/** Which cached queries a change can affect. Unknown changes refresh everything on screen. */
export function matcherFor(change: Change | null): KeyMatcher {
  if (change === null) return () => true;
  switch (change.type) {
    case "subject":
      return (id) => isSubjectList(id) || id === queryKeys.subject(change.subjectId);
    case "event":
      return (id) => isSubjectList(id) || isSubjectDetail(id) || isEventQuery(id);
    case "view":
      return (id) => isViewList(id) || id === queryKeys.view(change.viewId);
    case "ingest":
      return (id) => id === queryKeys.health || isSubjectList(id) || isSubjectDetail(id) || isEventQuery(id);
    case "group":
    case "organize":
    case "proposal":
      // Organization notices (panel v2): the screen of the folders refines these; until then everything refreshes.
      return () => true;
  }
}

/** Keeps the live stream open and refreshes the affected queries on every `change` event. */
export function useLiveUpdates(cache: QueryCache, createEventSource: EventSourceFactory): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>("connecting");

  useEffect(() => {
    let source: EventSourceLike | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let wasInterrupted = false;
    let disposed = false;

    const connect = () => {
      const current = createEventSource(STREAM_URL);
      source = current;
      current.addEventListener("open", () => {
        attempts = 0;
        setStatus("live");
        if (wasInterrupted) {
          wasInterrupted = false;
          cache.invalidate(() => true);
        }
      });
      current.addEventListener(CHANGE_EVENT, (event) => {
        cache.invalidate(matcherFor(parseChange((event as MessageEvent).data)));
      });
      current.addEventListener("error", () => {
        if (disposed) return;
        wasInterrupted = true;
        setStatus("reconnecting");
        if (current.readyState !== EVENT_SOURCE_CLOSED) return;
        current.close();
        const delay = Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
        attempts += 1;
        retryTimer = setTimeout(connect, delay);
      });
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      source?.close();
    };
  }, [cache, createEventSource]);

  return status;
}
