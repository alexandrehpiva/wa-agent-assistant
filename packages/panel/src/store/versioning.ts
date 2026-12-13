import type { ClientSession, Collection } from "mongodb";
import type { SubjectDocument } from "./documents.js";

/** Options carrying the transaction session when there is one. */
export type SessionOptions = { session?: ClientSession };

export function sessionOptions(session: ClientSession | undefined): SessionOptions {
  return session === undefined ? {} : { session };
}

/**
 * A subject stored before the organization fields has no `version` and reads as 1. Before the first `$inc` the field
 * is written, so that first write really moves it from 1 to 2 and a caller holding version 1 notices.
 */
export async function normalizeSubjectVersion(
  subjects: Collection<SubjectDocument>,
  id: string,
  options: SessionOptions = {},
): Promise<void> {
  await subjects.updateOne({ _id: id, version: { $exists: false } }, { $set: { version: 1 } }, options);
}
