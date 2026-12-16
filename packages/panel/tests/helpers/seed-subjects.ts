/**
 * Fixtures that put subjects straight into the test database, the way another writer (the classifier of an older run,
 * a hand edit) could have left them. Production code has no door for this: titles, statuses and states change only
 * through the organization engine.
 */
import type { Db } from "mongodb";
import { type Actor, type SessionRef, SUBJECT_DEFAULTS, type Subject } from "../../src/contracts/domain.js";
import { mergeSessions } from "../../src/contracts/sessions.js";
import { newId, type SubjectDocument, subjectFromDocument } from "../../src/store/documents.js";

export interface NewSubject {
  title: string;
  status: string;
  sessions: SessionRef[];
  createdBy: Actor;
  at: number;
}

/** Inserts an open subject outside any folder, with the defaults a subject made by the engine has. */
export async function seedSubject(db: Db, input: NewSubject): Promise<Subject> {
  const stamp = Date.now();
  const document: SubjectDocument = {
    _id: newId(),
    title: input.title,
    status: input.status,
    state: "open",
    sessions: mergeSessions([], input.sessions),
    openPendingCount: 0,
    lastActivityAt: input.at,
    createdAt: stamp,
    updatedAt: stamp,
    createdBy: input.createdBy,
    ...SUBJECT_DEFAULTS,
  };
  await db.collection<SubjectDocument>("subjects").insertOne(document);
  return subjectFromDocument(document);
}

/** Rewrites fields of a subject behind the engine's back and raises its version, as a concurrent writer would. */
export async function editSubjectDirectly(
  db: Db,
  id: string,
  patch: Partial<Pick<SubjectDocument, "title" | "status" | "state">>,
): Promise<void> {
  const result = await db
    .collection<SubjectDocument>("subjects")
    .updateOne({ _id: id }, { $set: { ...patch, updatedAt: Date.now() }, $inc: { version: 1 } });
  if (result.matchedCount === 0) throw new Error(`subject ${id} not found`);
}
