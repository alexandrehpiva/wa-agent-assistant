/**
 * Mongo documents. Ids are strings (hex ObjectIds, so they sort by creation time) stored in `_id`; the domain
 * types carry them as `id`.
 */
import type { Proposal } from "@wa-agent/contracts";
import { ObjectId } from "mongodb";
import {
  type ChangeRecord,
  EVENT_DEFAULTS,
  type Group,
  type Outgoing,
  type PanelEvent,
  SUBJECT_DEFAULTS,
  type Subject,
  type View,
} from "../contracts/domain.js";

export type DocumentOf<T extends { id: string }> = Omit<T, "id"> & { _id: string };

/**
 * A stored document may predate a field of the contract (the organization fields of panel v2), so those fields are
 * optional here and `subjectFromDocument` / `eventFromDocument` give them their defaults on read. No migration runs.
 */
type WithOptional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

/**
 * `touchEpoch` is a hidden counter the engine bumps to make a transaction conflict with another writer of the same
 * document (see `GuardStore`). It is not part of the contract: the mappers below drop it, so no reader ever sees it.
 */
interface Touchable {
  touchEpoch?: number;
}

export type SubjectDocument = WithOptional<DocumentOf<Subject>, keyof typeof SUBJECT_DEFAULTS> & Touchable;
export type EventDocument = WithOptional<DocumentOf<PanelEvent>, keyof typeof EVENT_DEFAULTS>;
export type ViewDocument = DocumentOf<View>;
export type GroupDocument = DocumentOf<Group> & Touchable;
export type ChangeDocument = DocumentOf<ChangeRecord>;
export type ProposalDocument = DocumentOf<Proposal>;
export type OutgoingDocument = WithOptional<DocumentOf<Outgoing>, "pendingRefs">;

export const COLLECTIONS = {
  subjects: "subjects",
  events: "events",
  views: "views",
  outgoing: "outgoing",
  groups: "groups",
  changes: "changes",
  proposals: "proposals",
  ingestState: "ingest_state",
  guards: "organize_guards",
  settings: "settings",
  settingsChanges: "settings_changes",
  classifierCorrections: "classifier_corrections",
  pushSubscriptions: "push_subscriptions",
  notifications: "notifications",
} as const;

export function newId(): string {
  return new ObjectId().toHexString();
}

export function fromDocument<T extends { id: string }>(document: DocumentOf<T>): T {
  const { _id, ...rest } = document;
  return { id: _id, ...rest } as unknown as T;
}

/** A subject as the contract defines it, with the defaults of a subject stored before the organization fields. */
export function subjectFromDocument(document: SubjectDocument): Subject {
  const { _id, touchEpoch: _hidden, ...rest } = document;
  return { id: _id, ...SUBJECT_DEFAULTS, ...rest };
}

/** A folder as the contract defines it: the hidden `touchEpoch` is dropped. */
export function groupFromDocument(document: GroupDocument): Group {
  const { _id, touchEpoch: _hidden, ...rest } = document;
  return { id: _id, ...rest };
}

/** An event as the contract defines it, with the defaults of an event stored before `movedFrom`. */
export function eventFromDocument(document: EventDocument): PanelEvent {
  const { _id, ...rest } = document;
  return { id: _id, ...EVENT_DEFAULTS, ...rest };
}

/** An outgoing message as the contract defines it: one stored before `pendingRefs` reads as having none. */
export function outgoingFromDocument(document: OutgoingDocument): Outgoing {
  const { _id, ...rest } = document;
  return { id: _id, pendingRefs: [], ...rest };
}

export function toDocument<T extends { id: string }>(value: T): DocumentOf<T> {
  const { id, ...rest } = value;
  return { _id: id, ...rest } as unknown as DocumentOf<T>;
}

/** Duplicate key error of the server (unique index violated). */
export function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;
}

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} was not found`);
    this.name = "NotFoundError";
  }
}
