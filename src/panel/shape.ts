/**
 * What the model sees of the panel's records. The panel keeps summaries that the classifier wrote about third-party
 * messages, and other sessions can publish there too, so the only text trusted as such is text written by the owner
 * (`createdBy: "owner"`). Everything else goes out in `untrusted_*` fields inside the data envelope, like the
 * unverified working-memory subjects. Ids that WhatsApp chooses are replaced by safe ids. Structural fields (ids,
 * times, counts, states, kinds) pass through. The decision uses only `createdBy`, never the words of the text.
 */

import { PanelActor, type PanelEvent, type PanelSubject, type PanelView } from "@wa-agent/contracts";
import { toSafeMessageId, wrapUntrustedMemory } from "../core/untrusted.js";

type SessionRef = PanelSubject["sessions"][number];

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

export function shapeSubject(subject: PanelSubject): unknown {
  return {
    id: subject.id,
    state: subject.state,
    openPendingCount: subject.openPendingCount,
    lastActivityAt: subject.lastActivityAt,
    createdAt: subject.createdAt,
    updatedAt: subject.updatedAt,
    createdBy: subject.createdBy,
    ...textField("title", subject.title, subject.createdBy === PanelActor.Owner),
    // The owner cannot write the status through the panel API: it always comes from the classifier or a session.
    untrusted_status: subject.status === "" ? null : wrapUntrustedMemory(subject.status),
    sessions: shapeSessions(subject.sessions),
  };
}

function shapeSource(source: PanelEvent["source"]): unknown {
  return source.type === "whatsapp"
    ? { type: source.type, messageId: toSafeMessageId(source.messageId), seq: source.seq }
    : source;
}

export function shapeEvent(event: PanelEvent): unknown {
  const trusted = event.createdBy === PanelActor.Owner;
  return {
    id: event.id,
    subjectId: event.subjectId,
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
          ...textField("title", event.pending.title, trusted),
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
