/**
 * Applies a classifier answer to the repositories. Pure over the ports: the answer is checked for structure only
 * (known seqs, known subject and pending ids, declared new subjects); nothing is guessed from message text.
 */
import type { Change, ChangeBus } from "../contracts/bus.js";
import {
  Actor,
  type PanelEvent,
  PendingStatus,
  type SelfChatMessage,
  type SessionRef,
} from "../contracts/domain.js";
import type { ClassifierInput, ClassifierOutput, Repositories } from "../contracts/ports.js";
import { CorrectionTracker } from "./corrections.js";
import { applyPendingChanges } from "./pending-changes.js";
import { ingestTexts } from "./texts.js";

export interface ApplyResult {
  events: number;
  unplaced: number;
  subjectsCreated: number;
  pendingsOpened: number;
  pendingsResolved: number;
  pendingsReopened: number;
  pendingsRetitled: number;
  /** Pending changes dropped because the target was unknown, stale or malformed. */
  pendingChangesDiscarded: number;
}

type Item = ClassifierOutput["items"][number];

function dedupeSessions(sessions: SessionRef[]): SessionRef[] {
  const byCode = new Map<string, SessionRef>();
  for (const session of sessions) {
    const known = byCode.get(session.code);
    if (known === undefined || (known.name === null && session.name !== null))
      byCode.set(session.code, session);
  }
  return [...byCode.values()];
}

/** Resolves `subjectRef` values to subject ids, creating each declared new subject once. */
class SubjectResolver {
  private readonly known: Set<string>;
  private readonly declared = new Map<string, { title: string; status: string }>();
  private readonly created = new Map<string, string>();
  createdCount = 0;

  constructor(
    input: ClassifierInput,
    output: ClassifierOutput,
    private readonly repos: Repositories,
  ) {
    this.known = new Set(input.subjects.map((subject) => subject.id));
    for (const declaration of output.newSubjects) {
      if (!this.declared.has(declaration.ref)) {
        this.declared.set(declaration.ref, { title: declaration.title, status: declaration.status });
      }
    }
  }

  /** Id of the subject, or null when the ref is null or unknown. `at` dates a subject created now. */
  async resolve(ref: string | null, at: number, create: boolean): Promise<string | null> {
    if (ref === null) return null;
    if (this.known.has(ref)) return ref;
    const existing = this.created.get(ref);
    if (existing !== undefined) return existing;
    const declaration = this.declared.get(ref);
    if (declaration === undefined || !create) return null;
    const subject = await this.repos.subjects.create({
      title: declaration.title,
      status: declaration.status,
      sessions: [],
      createdBy: Actor.Classifier,
      at,
    });
    this.created.set(ref, subject.id);
    this.createdCount += 1;
    return subject.id;
  }
}

export async function applyClassification(
  deps: {
    repos: Repositories;
    bus: ChangeBus;
    language: string;
    clock?: () => number;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  },
  input: ClassifierInput,
  output: ClassifierOutput,
): Promise<ApplyResult> {
  const { repos } = deps;
  const changes: Change[] = [];
  const touched = new Map<string, number>();
  const result: ApplyResult = {
    events: 0,
    unplaced: 0,
    subjectsCreated: 0,
    pendingsOpened: 0,
    pendingsResolved: 0,
    pendingsReopened: 0,
    pendingsRetitled: 0,
    pendingChangesDiscarded: 0,
  };

  const corrections = new CorrectionTracker();
  const touch = (subjectId: string, at: number) => {
    touched.set(subjectId, Math.max(touched.get(subjectId) ?? at, at));
  };

  try {
    const batch = new Map<number, SelfChatMessage>(input.messages.map((message) => [message.seq, message]));
    const itemsBySeq = new Map<number, Item>();
    for (const item of output.items) {
      if (batch.has(item.seq) && !itemsBySeq.has(item.seq)) itemsBySeq.set(item.seq, item);
    }
    const resolver = new SubjectResolver(input, output, repos);
    const openedBySeq = new Map<number, string>();
    const unplacedSummary = ingestTexts(deps.language).unclassified;

    const messages = [...batch.values()].sort((a, b) => a.seq - b.seq);
    for (const message of messages) {
      const item = itemsBySeq.get(message.seq);
      if (item === undefined) {
        const event = await insertEvent(repos, message, null, "other", unplacedSummary, [], null);
        changes.push({ type: "event", eventId: event.id, subjectId: null });
        result.events += 1;
        result.unplaced += 1;
        continue;
      }

      const subjectId = await resolver.resolve(item.subjectRef, message.at, true);
      const sessions = dedupeSessions(item.sessions);
      const event = await insertEvent(
        repos,
        message,
        subjectId,
        item.kind,
        item.summary,
        sessions,
        item.pendingTitle,
      );
      changes.push({ type: "event", eventId: event.id, subjectId });
      result.events += 1;
      if (item.pendingTitle !== null && event.pending !== null) {
        result.pendingsOpened += 1;
        openedBySeq.set(message.seq, event.id);
        corrections.opened(subjectId);
      }
      if (subjectId !== null) {
        if (sessions.length > 0) await repos.subjects.update(subjectId, { addSessions: sessions });
        touch(subjectId, message.at);
      }
    }

    const lastAt = messages[messages.length - 1]?.at;
    const settled = await applyPendingChanges(output.pendingChanges, {
      repos,
      input,
      openedBySeq,
      at: lastAt ?? (deps.clock ?? Date.now)(),
    });
    for (const event of settled.changedEvents) {
      changes.push({ type: "event", eventId: event.id, subjectId: event.subjectId });
      if (event.subjectId !== null) touch(event.subjectId, lastAt ?? event.at);
    }
    corrections.settled(settled.changedEvents);
    result.pendingsResolved = settled.resolved;
    result.pendingsReopened = settled.reopened;
    result.pendingsRetitled = settled.retitled;
    result.pendingChangesDiscarded = settled.discarded;

    for (const update of output.statusUpdates) {
      const subjectId = await resolver.resolve(update.subjectRef, lastAt ?? 0, false);
      if (subjectId === null) continue;
      await repos.subjects.update(subjectId, { status: update.status });
      corrections.statusChanged(subjectId);
      touch(subjectId, touched.get(subjectId) ?? lastAt ?? 0);
    }

    for (const [subjectId, at] of touched) {
      await repos.subjects.touch(subjectId, at);
      changes.push({ type: "subject", subjectId });
    }
    result.subjectsCreated = resolver.createdCount;
    await corrections.flush(deps, messages, output.items);
    return result;
  } finally {
    // Whatever was written before a failure is still announced.
    for (const change of changes) deps.bus.publish(change);
  }
}

function insertEvent(
  repos: Repositories,
  message: SelfChatMessage,
  subjectId: string | null,
  kind: PanelEvent["kind"],
  summary: string,
  sessions: SessionRef[],
  pendingTitle: string | null,
): Promise<PanelEvent> {
  return repos.events.insert({
    subjectId,
    kind,
    at: message.at,
    summary,
    sessions,
    pending:
      pendingTitle === null
        ? null
        : {
            title: pendingTitle,
            status: PendingStatus.Open,
            openedAt: message.at,
            doneAt: null,
            doneBy: null,
          },
    source: { type: "whatsapp", messageId: message.messageId, seq: message.seq },
    viewId: null,
    createdBy: Actor.Classifier,
  });
}
