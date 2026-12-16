/**
 * In-memory implementations of the repository ports, faithful to their documented behaviour: ordering,
 * idempotent insert by WhatsApp message id, `touch` recomputing the open pending count, sessions merged by code.
 */
import { type ClassifierCorrection, PANEL_LIMITS } from "@wa-agent/contracts";
import {
  type Actor,
  EVENT_DEFAULTS,
  type PanelEvent,
  PendingStatus,
  type SessionRef,
  SUBJECT_DEFAULTS,
  type Subject,
  SubjectState,
} from "../../src/contracts/domain.js";
import {
  ClassifierWriteResult,
  type ClassifierWriter,
  type EventQuery,
  type EventRepository,
  type IngestState,
  type IngestStateRepository,
  type NewClassifierCorrection,
  type NewEvent,
  type Repositories,
  type SubjectRepository,
} from "../../src/contracts/ports.js";
import { retitleWriteVerdict, statusWriteVerdict } from "../../src/organize/classifier-rules.js";
import { requirePendingItem } from "../../src/organize/load.js";
import type { NewSubject } from "./seed-subjects.js";

/** Writes the ingestion tests use to set a scene. The real repositories have no such doors. */
export interface SubjectFixtures {
  create(input: NewSubject): Promise<Subject>;
  update(
    id: string,
    patch: {
      title?: string;
      status?: string;
      state?: SubjectState;
      locked?: boolean;
      mergedInto?: string | null;
    },
  ): Promise<Subject>;
}

export interface EventFixtures {
  setPending(id: string, status: PendingStatus, by: Actor, at: number): Promise<PanelEvent>;
  retitlePending(id: string, title: string): Promise<PanelEvent>;
}

export interface MemoryRepos extends Omit<Repositories, "subjects" | "events"> {
  subjects: SubjectRepository & SubjectFixtures;
  events: EventRepository & EventFixtures;
  /** The classifier's writer over these repositories: honours locks, follows merges, ignores archived subjects. */
  writer: ClassifierWriter;
  /** Every subject, in creation order. */
  allSubjects(): Subject[];
  /** Every event, in insertion order. */
  allEvents(): PanelEvent[];
  /** Every correction the classifier recorded, in order. */
  allCorrections(): ClassifierCorrection[];
  /** Number of calls to `events.insert`, including idempotent repeats. */
  insertCalls(): number;
}

function mergeSessions(current: SessionRef[], added: SessionRef[]): SessionRef[] {
  const merged = new Map(current.map((session) => [session.code, session]));
  for (const session of added) {
    const known = merged.get(session.code);
    if (known === undefined) merged.set(session.code, session);
    else if (known.name === null && session.name !== null)
      merged.set(session.code, { ...known, name: session.name });
  }
  return [...merged.values()];
}

export function createMemoryRepos(clock: () => number = Date.now): MemoryRepos {
  const subjects = new Map<string, Subject>();
  const events = new Map<string, PanelEvent>();
  const byMessageId = new Map<string, string>();
  let subjectCounter = 0;
  let eventCounter = 0;
  let insertCalls = 0;
  let state: IngestState = {
    lastSeq: null,
    lastBatchAt: null,
    lastError: null,
    lastErrorAt: null,
    backfilled: false,
  };

  const countOpen = (subjectId: string): number =>
    [...events.values()].filter((e) => e.subjectId === subjectId && e.pending?.status === PendingStatus.Open)
      .length;

  const requireSubject = (id: string): Subject => {
    const subject = subjects.get(id);
    if (subject === undefined) throw new Error(`subject ${id} not found`);
    return subject;
  };
  const requireEvent = (id: string): PanelEvent => {
    const event = events.get(id);
    if (event === undefined) throw new Error(`event ${id} not found`);
    return event;
  };

  const subjectRepo: SubjectRepository & SubjectFixtures = {
    async list(query) {
      return [...subjects.values()]
        .filter((s) => query.state === undefined || s.state === query.state)
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .slice(0, query.limit);
    },
    async get(id) {
      return subjects.get(id) ?? null;
    },
    async create(input: NewSubject) {
      subjectCounter += 1;
      const now = clock();
      const subject: Subject = {
        id: `subject-${subjectCounter}`,
        title: input.title,
        status: input.status,
        state: SubjectState.Open,
        sessions: mergeSessions([], input.sessions),
        openPendingCount: 0,
        lastActivityAt: input.at,
        createdAt: now,
        updatedAt: now,
        createdBy: input.createdBy,
        ...SUBJECT_DEFAULTS,
      };
      subjects.set(subject.id, subject);
      return subject;
    },
    async update(id, patch) {
      const current = requireSubject(id);
      const next: Subject = {
        ...current,
        title: patch.title ?? current.title,
        status: patch.status ?? current.status,
        state: patch.state ?? current.state,
        locked: patch.locked ?? current.locked,
        mergedInto: patch.mergedInto === undefined ? current.mergedInto : patch.mergedInto,
        updatedAt: clock(),
      };
      subjects.set(id, next);
      return next;
    },
    async addSessions(id, sessions) {
      const current = requireSubject(id);
      const next: Subject = {
        ...current,
        sessions: mergeSessions(current.sessions, sessions),
        updatedAt: clock(),
      };
      subjects.set(id, next);
      return next;
    },
    async touch(id, at) {
      const current = requireSubject(id);
      const next: Subject = {
        ...current,
        lastActivityAt: Math.max(current.lastActivityAt, at),
        openPendingCount: countOpen(id),
        updatedAt: clock(),
      };
      subjects.set(id, next);
      return next;
    },
  };

  const eventRepo: EventRepository & EventFixtures = {
    async list(query: EventQuery) {
      return [...events.values()]
        .filter((e) => query.subjectId === undefined || e.subjectId === query.subjectId)
        .filter((e) => query.before === undefined || e.at < query.before)
        .filter((e) => {
          if (query.filter === "pending_open") return e.pending?.status === PendingStatus.Open;
          if (query.filter === "pending_done") return e.pending?.status === PendingStatus.Done;
          return true;
        })
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
        .slice(0, query.limit);
    },
    async get(id) {
      return events.get(id) ?? null;
    },
    async insert(input: NewEvent) {
      insertCalls += 1;
      if (input.source.type === "whatsapp") {
        const existingId = byMessageId.get(input.source.messageId);
        if (existingId !== undefined) return requireEvent(existingId);
      }
      eventCounter += 1;
      const event: PanelEvent = {
        ...input,
        ...EVENT_DEFAULTS,
        id: `event-${String(eventCounter).padStart(4, "0")}`,
        createdAt: clock(),
      };
      events.set(event.id, event);
      if (input.source.type === "whatsapp") byMessageId.set(input.source.messageId, event.id);
      return event;
    },
    async setPending(id, status, by, at) {
      const current = requireEvent(id);
      if (current.pending === null) throw new Error(`event ${id} has no pending item`);
      const done = status === PendingStatus.Done;
      const next: PanelEvent = {
        ...current,
        pending: { ...current.pending, status, doneAt: done ? at : null, doneBy: done ? by : null },
      };
      events.set(id, next);
      return next;
    },
    async retitlePending(id, title) {
      const current = requireEvent(id);
      if (current.pending === null) throw new Error(`event ${id} has no pending item`);
      const next: PanelEvent = { ...current, pending: { ...current.pending, title } };
      events.set(id, next);
      return next;
    },
    async move(id, subjectId) {
      const next = { ...requireEvent(id), subjectId };
      events.set(id, next);
      return next;
    },
    async openPendings(limit) {
      return [...events.values()]
        .filter((e) => e.pending?.status === PendingStatus.Open)
        .sort((a, b) => b.at - a.at)
        .slice(0, limit);
    },
    async recentlyDone(since, limit) {
      return [...events.values()]
        .filter((e) => e.pending?.status === PendingStatus.Done && (e.pending.doneAt ?? 0) >= since)
        .sort((a, b) => (b.pending?.doneAt ?? 0) - (a.pending?.doneAt ?? 0))
        .slice(0, limit);
    },
    async countOpenPendings(subjectId) {
      return countOpen(subjectId);
    },
    async linkOutgoing(id, outgoingId) {
      const event = requireEvent(id);
      if (event.pending === null) return;
      const linked = (event.pending.linkedOutgoingIds ?? []).filter((known) => known !== outgoingId);
      const kept = [...linked, outgoingId].slice(-PANEL_LIMITS.pendingLinkedOutgoing);
      events.set(id, { ...event, pending: { ...event.pending, linkedOutgoingIds: kept } });
    },
  };

  const ingestRepo: IngestStateRepository = {
    async get() {
      return { ...state };
    },
    async save(patch) {
      state = { ...state, ...patch };
      return { ...state };
    },
  };

  const writer: ClassifierWriter = {
    async createSubject({ title, status, at }) {
      const subject = await subjectRepo.create({ title, status, sessions: [], at, createdBy: "classifier" });
      return { subject, changeId: `change-${subject.id}` };
    },
    async placeable(subjectId) {
      let current = subjects.get(subjectId) ?? null;
      for (let hops = 0; current !== null && current.mergedInto != null && hops < 10; hops += 1) {
        current = subjects.get(current.mergedInto) ?? null;
      }
      if (current === null) return null;
      return current.state === SubjectState.Open || current.state === SubjectState.Closed ? current : null;
    },
    async setStatus(subjectId, status) {
      // The same verdicts as the writer over the engine: one function says when nothing is written.
      const verdict = statusWriteVerdict(requireSubject(subjectId), status);
      if (verdict !== ClassifierWriteResult.Applied) return { result: verdict, changeId: null };
      await subjectRepo.update(subjectId, { status });
      return { result: ClassifierWriteResult.Applied, changeId: `change-status-${subjectId}` };
    },
    async setPending(eventId, status, at) {
      const current = requireEvent(eventId);
      if (requirePendingItem(current).status === status) return { event: current, changeId: null };
      const event = await eventRepo.setPending(eventId, status, "classifier", at);
      return { event, changeId: `change-pending-${eventId}` };
    },
    async retitlePending(eventId, title) {
      const current = requireEvent(eventId);
      requirePendingItem(current);
      const holder = current.subjectId === null ? null : (subjects.get(current.subjectId) ?? null);
      const verdict = retitleWriteVerdict(current, holder, title);
      if (verdict !== ClassifierWriteResult.Applied) return { result: verdict, event: null, changeId: null };
      const event = await eventRepo.retitlePending(eventId, title);
      return { result: ClassifierWriteResult.Applied, event, changeId: `change-retitle-${eventId}` };
    },
  };

  const corrections: { correction: NewClassifierCorrection; at: number }[] = [];

  return {
    writer,
    subjects: subjectRepo,
    events: eventRepo,
    views: {
      async list() {
        return [];
      },
      async get() {
        return null;
      },
      async create() {
        throw new Error("views are not used by the ingestion tests");
      },
      async update() {
        throw new Error("views are not used by the ingestion tests");
      },
    },
    outgoing: {
      async create() {
        throw new Error("outgoing messages are not used by the ingestion tests");
      },
      async list() {
        return [];
      },
      async getMany() {
        return [];
      },
    },
    ingest: ingestRepo,
    settings: {
      async read() {
        return { version: 0, values: {} };
      },
      async apply() {
        throw new Error("settings are not used by the ingestion tests");
      },
      async record() {
        throw new Error("settings are not used by the ingestion tests");
      },
      async history() {
        return [];
      },
      async organizeStepsPerHour() {
        throw new Error("settings are not used by the ingestion tests");
      },
      async undoToastSeconds() {
        throw new Error("settings are not used by the ingestion tests");
      },
    },
    corrections: {
      async record(items, at) {
        for (const correction of items) corrections.push({ correction, at });
      },
      async list({ since, until }) {
        return corrections
          .filter(({ correction }) => correction.turnWindow.to >= since && correction.turnWindow.from < until)
          .map(({ correction, at }) => ({ ...correction, at }));
      },
    },
    allCorrections: () => corrections.map(({ correction, at }) => ({ ...correction, at })),
    allSubjects: () => [...subjects.values()],
    allEvents: () => [...events.values()],
    insertCalls: () => insertCalls,
  };
}
