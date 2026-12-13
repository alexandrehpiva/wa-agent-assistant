import { type PanelEvent, type SelfChatMessage, SubjectState } from "../contracts/domain.js";
import {
  type ClassifierInput,
  ClassifierMode,
  type DaemonPort,
  type RecentEventContext,
  type Repositories,
} from "../contracts/ports.js";

/** Most open subjects and open pending items sent as context. */
export const CONTEXT_SUBJECT_LIMIT = 200;
export const CONTEXT_PENDING_LIMIT = 200;
/** Pending items finished in this window can still be reopened by the classifier. */
export const RECENTLY_DONE_WINDOW_MS = 48 * 3_600_000;
export const CONTEXT_DONE_LIMIT = 50;
/** Caps of the recent events block, so the prompt does not grow without bound. */
export const CONTEXT_EVENT_SUBJECT_LIMIT = 15;
export const CONTEXT_EVENTS_PER_SUBJECT = 6;
export const CONTEXT_EVENT_TOTAL_LIMIT = 120;

/**
 * Subjects whose recent events are shown: those with an open or lately finished pending item first, then the most
 * recently active ones (a batch is not classified yet, so which subjects it touches is not known here).
 */
function subjectsForRecentEvents(withPendings: (string | null)[], byActivity: string[]): string[] {
  const chosen = new Set<string>();
  for (const id of [...withPendings, ...byActivity]) {
    if (id !== null) chosen.add(id);
    if (chosen.size >= CONTEXT_EVENT_SUBJECT_LIMIT) break;
  }
  return [...chosen];
}

function toRecentEvent(event: PanelEvent & { subjectId: string }): RecentEventContext {
  return {
    eventId: event.id,
    subjectId: event.subjectId,
    at: event.at,
    kind: event.kind,
    summary: event.summary,
    pendingTitle: event.pending?.title ?? null,
    pendingStatus: event.pending?.status ?? null,
  };
}

export async function buildClassifierInput(input: {
  mode?: ClassifierMode;
  language: string;
  messages: SelfChatMessage[];
  repos: Repositories;
  daemon: DaemonPort;
  /** Epoch ms; dates the window of recently finished pending items. Defaults to the clock. */
  now?: number;
}): Promise<ClassifierInput> {
  const now = input.now ?? Date.now();
  const [subjects, pendingEvents, doneEvents, assistantTopics] = await Promise.all([
    input.repos.subjects.list({ state: SubjectState.Open, limit: CONTEXT_SUBJECT_LIMIT }),
    input.repos.events.openPendings(CONTEXT_PENDING_LIMIT),
    input.repos.events.recentlyDone(now - RECENTLY_DONE_WINDOW_MS, CONTEXT_DONE_LIMIT),
    input.daemon.assistantTopics(),
  ]);
  const chosen = subjectsForRecentEvents(
    [...pendingEvents, ...doneEvents].map((event) => event.subjectId),
    subjects.map((subject) => subject.id),
  );
  const perSubject = await Promise.all(
    chosen.map((subjectId) =>
      input.repos.events.list({ subjectId, filter: "all", limit: CONTEXT_EVENTS_PER_SUBJECT }),
    ),
  );
  const recentEvents = perSubject
    .flat()
    .slice(0, CONTEXT_EVENT_TOTAL_LIMIT)
    .flatMap((event) =>
      event.subjectId === null ? [] : [toRecentEvent({ ...event, subjectId: event.subjectId })],
    );
  return {
    mode: input.mode ?? ClassifierMode.Batch,
    language: input.language,
    messages: input.messages,
    subjects: subjects.map((subject) => ({
      id: subject.id,
      title: subject.title,
      status: subject.status,
      sessions: subject.sessions,
    })),
    openPendings: pendingEvents.flatMap((event) =>
      event.pending === null
        ? []
        : [
            {
              eventId: event.id,
              subjectId: event.subjectId,
              title: event.pending.title,
              openedAt: event.pending.openedAt,
            },
          ],
    ),
    recentlyDone: doneEvents.flatMap((event) =>
      event.pending === null || event.pending.doneAt === null || event.pending.doneBy === null
        ? []
        : [
            {
              eventId: event.id,
              subjectId: event.subjectId,
              title: event.pending.title,
              doneAt: event.pending.doneAt,
              doneBy: event.pending.doneBy,
            },
          ],
    ),
    recentEvents,
    assistantTopics,
  };
}
