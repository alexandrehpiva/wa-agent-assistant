/**
 * Mongo documents. Ids are strings (hex ObjectIds, so they sort by creation time) stored in `_id`; the domain
 * types carry them as `id`.
 */
import { ObjectId } from "mongodb";
import type { Outgoing, PanelEvent, Subject, View } from "../contracts/domain.js";

export type DocumentOf<T extends { id: string }> = Omit<T, "id"> & { _id: string };

export type SubjectDocument = DocumentOf<Subject>;
export type EventDocument = DocumentOf<PanelEvent>;
export type ViewDocument = DocumentOf<View>;
export type OutgoingDocument = DocumentOf<Outgoing>;

export const COLLECTIONS = {
  subjects: "subjects",
  events: "events",
  views: "views",
  outgoing: "outgoing",
  ingestState: "ingest_state",
} as const;

export function newId(): string {
  return new ObjectId().toHexString();
}

export function fromDocument<T extends { id: string }>(document: DocumentOf<T>): T {
  const { _id, ...rest } = document;
  return { id: _id, ...rest } as unknown as T;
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
