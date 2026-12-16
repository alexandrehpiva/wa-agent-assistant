/**
 * What the model sees of the panel's records. The panel keeps summaries that the classifier wrote about third-party
 * messages, and other sessions can publish there too, so the only text trusted as such is text written by the owner
 * (the owner wrote it last: `titleBy`, else `createdBy`, is `owner`). Everything else goes out in `untrusted_*`
 * fields inside the data envelope, like the unverified working-memory subjects. A title the owner created and the
 * assistant or a session later renamed is therefore not trusted. Ids that WhatsApp chooses are replaced by safe ids.
 * Structural fields (ids, times, counts, states, kinds) pass through. The decision uses only the author fields, never
 * the words of the text.
 */

import {
  type BatchResponse,
  type CompareResponse,
  type EventsMoveResponse,
  OrganizeActor,
  type OrganizeWriteResponse,
  PanelActor,
  type PanelChangeView,
  type PanelEvent,
  type PanelView,
  type SimilarResponse,
  type SubjectRedirectResponse,
  type UndoResponse,
} from "@wa-agent/contracts";
import { toSafeMessageId, wrapUntrustedMemory } from "../core/untrusted.js";
import {
  type EventRead,
  type GroupRead,
  ownerWroteTitle,
  type SubjectDetailRead,
  type SubjectRead,
} from "./read-schemas.js";

type SessionRef = SubjectRead["sessions"][number];

/** `{ name: value }` when the writer is verified, otherwise `{ untrusted_name: <wrapped value> }`. */
function textField(name: string, value: string, trusted: boolean): Record<string, string> {
  return trusted ? { [name]: value } : { [`untrusted_${name}`]: wrapUntrustedMemory(value) };
}

/** Session references are free text written by the classifier or another writer: always untrusted. */
function shapeSessions(sessions: readonly SessionRef[]): unknown[] {
  return sessions.map((session) => ({
    untrusted_code: wrapUntrustedMemory(session.code),
    untrusted_name: session.name === null ? null : wrapUntrustedMemory(session.name),
  }));
}

/** A text that anybody but the owner may have written (descriptions, statuses, folder titles, reasons). */
function untrustedText(value: string | null): string | null {
  return value === null || value === "" ? null : wrapUntrustedMemory(value);
}

export function shapeSubject(subject: SubjectRead): unknown {
  return {
    id: subject.id,
    state: subject.state,
    groupId: subject.groupId,
    locked: subject.locked,
    version: subject.version,
    mergedInto: subject.mergedInto,
    openPendingCount: subject.openPendingCount,
    lastActivityAt: subject.lastActivityAt,
    createdAt: subject.createdAt,
    updatedAt: subject.updatedAt,
    createdBy: subject.createdBy,
    ...textField("title", subject.title, ownerWroteTitle(subject.createdBy, subject.titleBy)),
    // The owner cannot write the status through the panel API: it always comes from the classifier or a session.
    untrusted_status: untrustedText(subject.status),
    untrusted_description: untrustedText(subject.description),
    sessions: shapeSessions(subject.sessions),
  };
}

export function shapeGroup(group: GroupRead): unknown {
  return {
    id: group.id,
    // Folders are named by the owner, the assistant or a session: the title is the owner's only when the owner wrote
    // it last. A panel that does not say who wrote it (older) is read as not verified.
    ...textField("title", group.title, ownerWroteTitle(group.createdBy, group.titleBy)),
    untrusted_description: untrustedText(group.description),
    color: group.color,
    order: group.order,
    state: group.state,
    locked: group.locked,
    subjectCount: group.subjectCount,
    version: group.version,
  };
}

export function shapeSubjectDetail(detail: SubjectDetailRead): unknown {
  return {
    subject: shapeSubject(detail.subject),
    group:
      detail.group === null
        ? null
        : {
            id: detail.group.id,
            ...textField(
              "title",
              detail.group.title,
              ownerWroteTitle(detail.group.createdBy, detail.group.titleBy),
            ),
          },
    sessions: shapeSessions(detail.sessions),
    eventCounts: detail.eventCounts,
    firstActivityAt: detail.firstActivityAt,
    lastActivityAt: detail.lastActivityAt,
    tombstones: detail.tombstones,
    version: detail.version,
    locked: detail.locked,
  };
}

const shapeCodes = (codes: readonly string[]): string[] => codes.map((code) => wrapUntrustedMemory(code));

function shapeCompareSide(side: CompareResponse["a"]): unknown {
  return {
    id: side.id,
    untrusted_title: wrapUntrustedMemory(side.title),
    untrusted_status: untrustedText(side.status),
    groupId: side.groupId,
    state: side.state,
    locked: side.locked,
    untrusted_sessions: shapeCodes(side.sessions),
    eventCountsByKind: side.eventCountsByKind,
    pendingOpen: side.pendingOpen,
    firstActivityAt: side.firstActivityAt,
    lastActivityAt: side.lastActivityAt,
  };
}

/** Signals of two subjects side by side. The panel gives no verdict and neither does this shape. */
export function shapeCompare(compare: CompareResponse): unknown {
  return {
    a: shapeCompareSide(compare.a),
    b: shapeCompareSide(compare.b),
    shared: {
      untrusted_sessions: shapeCodes(compare.shared.sessions),
      untrusted_sessionsOnlyA: shapeCodes(compare.shared.sessionsOnlyA),
      untrusted_sessionsOnlyB: shapeCodes(compare.shared.sessionsOnlyB),
      activityOverlapMs: compare.shared.activityOverlapMs,
      gapMs: compare.shared.gapMs,
      sharedSourceMessageIds: compare.shared.sharedSourceMessageIds.map(toSafeMessageId),
    },
  };
}

export function shapeSimilar(similar: SimilarResponse): unknown {
  return {
    candidates: similar.candidates.map((candidate) => ({
      subjectId: candidate.subjectId,
      untrusted_title: wrapUntrustedMemory(candidate.title),
      signals: {
        titleTokenOverlap: candidate.signals.titleTokenOverlap,
        ...(candidate.signals.sharedSessions
          ? { untrusted_sharedSessions: shapeCodes(candidate.signals.sharedSessions) }
          : {}),
        ...(candidate.signals.activityOverlapMs !== undefined
          ? { activityOverlapMs: candidate.signals.activityOverlapMs }
          : {}),
        ...(candidate.signals.gapMs !== undefined ? { gapMs: candidate.signals.gapMs } : {}),
      },
    })),
  };
}

/**
 * Keys of a change's `before` and `after` that hold ids, states and other structure. A string under any other key may
 * be a title, a status or a session name, so it goes out as `untrusted_<key>` inside the envelope: this list fails
 * closed (a new text field is untrusted until it is listed here).
 */
const STRUCTURAL_CHANGE_KEYS: ReadonlySet<string> = new Set([
  "groupId",
  "subjectId",
  "eventId",
  "eventIds",
  "movedFrom",
  "mergedInto",
  "state",
  "locked",
  "order",
  "color",
  "moved",
  "version",
]);

function shapeChangeValue(value: unknown, structural: boolean): unknown {
  if (typeof value === "string") return structural ? value : wrapUntrustedMemory(value);
  if (Array.isArray(value)) return value.map((item) => shapeChangeValue(item, structural));
  if (typeof value === "object" && value !== null) return shapeChangeRecord(value as Record<string, unknown>);
  return value;
}

function shapeChangeRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const structural = STRUCTURAL_CHANGE_KEYS.has(key);
    out[typeof value === "string" && !structural ? `untrusted_${key}` : key] = shapeChangeValue(
      value,
      structural,
    );
  }
  return out;
}

export function shapeChange(change: PanelChangeView): unknown {
  return {
    id: change.id,
    op: change.op,
    actor: change.actor,
    // The owner types its own reasons; the assistant's and the sessions' may repeat what a third party wrote.
    ...(change.reason === null
      ? { reason: null }
      : change.actor === OrganizeActor.Owner
        ? { reason: change.reason }
        : { untrusted_reason: wrapUntrustedMemory(change.reason) }),
    target: change.target,
    fields: change.fields,
    before: shapeChangeRecord(change.before),
    after: shapeChangeRecord(change.after),
    subjectIds: change.subjectIds,
    groupIds: change.groupIds,
    affectedEventIds: change.affectedEventIds,
    affectedEventCount: change.affectedEventCount,
    batchId: change.batchId,
    causedBy: change.causedBy,
    undoOf: change.undoOf,
    undoneBy: change.undoneBy,
    proposalId: change.proposalId,
    at: change.at,
    undone: change.undone,
  };
}

function shapeSource(source: EventRead["source"]): unknown {
  return source.type === "whatsapp"
    ? { type: source.type, messageId: toSafeMessageId(source.messageId), seq: source.seq }
    : source;
}

export function shapeEvent(event: EventRead): unknown {
  const trusted = event.createdBy === PanelActor.Owner;
  return {
    id: event.id,
    subjectId: event.subjectId,
    movedFrom: event.movedFrom,
    kind: event.kind,
    at: event.at,
    createdBy: event.createdBy,
    createdAt: event.createdAt,
    viewId: event.viewId,
    source: shapeSource(event.source),
    ...textField("summary", event.summary, trusted),
    sessions: shapeSessions(event.sessions),
    pending: event.pending
      ? {
          status: event.pending.status,
          openedAt: event.pending.openedAt,
          doneAt: event.pending.doneAt,
          doneBy: event.pending.doneBy,
          ...textField("title", event.pending.title, ownerWroteTitle(event.createdBy, event.pending.titleBy)),
          // The detail is never written by the owner (only the assistant and sessions attach one): always untrusted.
          ...(event.pending.detail === undefined ? {} : textField("detail", event.pending.detail, false)),
        }
      : null,
  };
}

/** Receipt of a write: ids and states only, the text the model just wrote (or the old text of the record) is not echoed. */
export function receiptOfEvent(event: PanelEvent): unknown {
  return {
    id: event.id,
    subjectId: event.subjectId,
    kind: event.kind,
    at: event.at,
    pending: event.pending
      ? { status: event.pending.status, openedAt: event.pending.openedAt, doneAt: event.pending.doneAt }
      : null,
  };
}

export function receiptOfView(view: PanelView): unknown {
  return {
    id: view.id,
    subjectId: view.subjectId,
    format: view.format,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

/**
 * Receipt of an organization step: the change id, the target (kind, id, new version) and the extra fields of the step
 * (moved event ids and recounts, re-pointed redirects). Identifiers, numbers and states only, built field by field so
 * nothing else the panel may add can reach the model.
 */
export function receiptOfStep(
  answer: OrganizeWriteResponse | EventsMoveResponse | SubjectRedirectResponse,
): unknown {
  const receipt: Record<string, unknown> = {
    changeId: answer.changeId,
    target: { kind: answer.target.kind, id: answer.target.id, version: answer.target.version },
  };
  if ("movedEventIds" in answer) {
    receipt.movedEventIds = answer.movedEventIds;
    receipt.subjects = answer.subjects.map((subject) => ({
      id: subject.id,
      eventCount: subject.eventCount,
      openPendingCount: subject.openPendingCount,
    }));
  }
  if ("repointed" in answer) receipt.repointed = answer.repointed;
  return receipt;
}

/** Result of a batch (applied or previewed): ids, numbers, states and error codes, no titles. */
export function receiptOfBatch(batch: BatchResponse): unknown {
  return {
    dryRun: batch.dryRun,
    ok: batch.ok,
    batchId: batch.batchId,
    steps: batch.steps.map((step) => ({
      index: step.index,
      tool: step.tool,
      status: step.status,
      effect: step.effect,
      error: step.error,
      ...(step.changeIds ? { changeIds: step.changeIds } : {}),
    })),
    totals: batch.totals,
  };
}

export function receiptOfUndo(answer: UndoResponse): unknown {
  return "undoChangeIds" in answer
    ? { undoChangeIds: answer.undoChangeIds, revertedChangeIds: answer.revertedChangeIds }
    : { ok: answer.ok, blockedBy: answer.blockedBy };
}

export function receiptOfProposal(proposal: { proposalId: string; preview: BatchResponse }): unknown {
  return { proposalId: proposal.proposalId, preview: receiptOfBatch(proposal.preview) };
}
