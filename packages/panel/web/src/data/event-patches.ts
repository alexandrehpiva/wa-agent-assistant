import type { PanelEvent, Subject } from "../api/types.js";
import { isEventQuery, isSubjectDetail, isSubjectList, NO_SUBJECT_SCOPE } from "./keys.js";

export interface EventPage {
  events: PanelEvent[];
  hasMore: boolean;
}

const EVENT_PREFIX = "events:";

function parseEventKey(id: string): { scope: string; variant: string } {
  const lastColon = id.lastIndexOf(":");
  return { scope: id.slice(EVENT_PREFIX.length, lastColon), variant: id.slice(lastColon + 1) };
}

const byOpenedDesc = (a: PanelEvent, b: PanelEvent) => b.at - a.at;
const byDoneDesc = (a: PanelEvent, b: PanelEvent) => (b.pending?.doneAt ?? 0) - (a.pending?.doneAt ?? 0);

function upsert(events: PanelEvent[], updated: PanelEvent, order: (a: PanelEvent, b: PanelEvent) => number) {
  return [updated, ...events.filter((event) => event.id !== updated.id)].sort(order);
}

function patchPage(id: string, page: EventPage, updated: PanelEvent): EventPage {
  const { scope, variant } = parseEventKey(id);
  const inScope = scope === (updated.subjectId ?? NO_SUBJECT_SCOPE);
  const present = page.events.some((event) => event.id === updated.id);
  if (variant === "pending_open" || variant === "pending_done") {
    const wanted = variant === "pending_open" ? "open" : "done";
    const belongs = inScope && updated.pending?.status === wanted;
    if (belongs) {
      return {
        ...page,
        events: upsert(page.events, updated, variant === "pending_open" ? byOpenedDesc : byDoneDesc),
      };
    }
    return present ? { ...page, events: page.events.filter((event) => event.id !== updated.id) } : page;
  }
  if (!present) return page;
  return { ...page, events: page.events.map((event) => (event.id === updated.id ? updated : event)) };
}

function bumpCount(subject: Subject, subjectId: string | null, delta: number): Subject {
  if (subject.id !== subjectId) return subject;
  return { ...subject, openPendingCount: Math.max(0, subject.openPendingCount + delta) };
}

/**
 * Cache update used for the optimistic resolve/reopen: moves the event between the pending lists, replaces it in
 * the timeline and adjusts the open-pending counters of its subject.
 */
export function eventUpdate(updated: PanelEvent, countDelta: number): (id: string, data: unknown) => unknown {
  return (id, data) => {
    if (isEventQuery(id)) return patchPage(id, data as EventPage, updated);
    if (isSubjectList(id)) {
      const subjects = data as Subject[];
      return subjects.map((subject) => bumpCount(subject, updated.subjectId, countDelta));
    }
    if (isSubjectDetail(id)) return bumpCount(data as Subject, updated.subjectId, countDelta);
    return data;
  };
}
