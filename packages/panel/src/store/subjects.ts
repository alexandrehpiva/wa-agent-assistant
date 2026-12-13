import { type Actor, SUBJECT_DEFAULTS, type SubjectState } from "../contracts/domain.js";
import type { NewSubject, SubjectRepository } from "../contracts/ports.js";
import { mergeSessions } from "../contracts/sessions.js";
import type { Collections } from "./collections.js";
import { NotFoundError, newId, type SubjectDocument, subjectFromDocument } from "./documents.js";
import { countOpenPendings } from "./pending-count.js";
import { normalizeSubjectVersion } from "./versioning.js";

export function createSubjectRepository(collections: Collections, now: () => number): SubjectRepository {
  const { subjects } = collections;

  async function require(id: string): Promise<SubjectDocument> {
    const document = await subjects.findOne({ _id: id });
    if (document === null) throw new NotFoundError("subject", id);
    return document;
  }

  return {
    async list({ state, limit }) {
      // Without a state, the default lists leave out tombstones and archived subjects.
      const filter =
        state === undefined ? { state: { $in: ["open", "closed"] as SubjectState[] } } : { state };
      const documents = await subjects
        .find(filter)
        .sort({ lastActivityAt: -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => subjectFromDocument(document));
    },

    async get(id) {
      const document = await subjects.findOne({ _id: id });
      return document === null ? null : subjectFromDocument(document);
    },

    async create(input: NewSubject) {
      const stamp = now();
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
        createdBy: input.createdBy as Actor,
        ...SUBJECT_DEFAULTS,
      };
      await subjects.insertOne(document);
      return subjectFromDocument(document);
    },

    async update(id, patch) {
      const current = await require(id);
      const set: Partial<SubjectDocument> = { updatedAt: now() };
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.status !== undefined) set.status = patch.status;
      if (patch.state !== undefined) set.state = patch.state as SubjectState;
      if (patch.addSessions !== undefined) set.sessions = mergeSessions(current.sessions, patch.addSessions);
      await normalizeSubjectVersion(subjects, id);
      const updated = await subjects.findOneAndUpdate(
        { _id: id },
        { $set: set, $inc: { version: 1 } },
        { returnDocument: "after" },
      );
      if (updated === null) throw new NotFoundError("subject", id);
      return subjectFromDocument(updated);
    },

    async touch(id, at) {
      await require(id);
      const count = await countOpenPendings(collections, id);
      await normalizeSubjectVersion(subjects, id);
      const updated = await subjects.findOneAndUpdate(
        { _id: id },
        [
          {
            $set: {
              lastActivityAt: { $max: ["$lastActivityAt", at] },
              // A new event only refreshes the activity; a changed count is a write to the subject.
              version: {
                $cond: [{ $ne: ["$openPendingCount", count] }, { $add: ["$version", 1] }, "$version"],
              },
              openPendingCount: count,
              updatedAt: now(),
            },
          },
        ],
        { returnDocument: "after" },
      );
      if (updated === null) throw new NotFoundError("subject", id);
      return subjectFromDocument(updated);
    },
  };
}
