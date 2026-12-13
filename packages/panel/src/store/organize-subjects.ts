import type { ClientSession, Filter } from "mongodb";
import type { SubjectPatch, SubjectStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { NotFoundError, type SubjectDocument, subjectFromDocument } from "./documents.js";
import { countOpenPendings } from "./pending-count.js";
import { normalizeSubjectVersion, sessionOptions } from "./versioning.js";

const PATCH_FIELDS = [
  "title",
  "titleBy",
  "status",
  "state",
  "groupId",
  "locked",
  "description",
  "mergedInto",
  "sessions",
] as const;

function setOf(patch: SubjectPatch, at: number): Partial<SubjectDocument> {
  const set: Partial<SubjectDocument> = { updatedAt: at };
  for (const field of PATCH_FIELDS) {
    const value = patch[field];
    if (value !== undefined) Object.assign(set, { [field]: value });
  }
  return set;
}

export function createSubjectStore(
  collections: Collections,
  session: ClientSession | undefined,
): SubjectStore {
  const { subjects } = collections;
  const options = sessionOptions(session);

  return {
    async get(id) {
      const document = await subjects.findOne({ _id: id }, options);
      return document === null ? null : subjectFromDocument(document);
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const documents = await subjects.find({ _id: { $in: [...ids] } }, options).toArray();
      return documents.map((document) => subjectFromDocument(document));
    },

    async list({ states, groupId, limit }) {
      const filter: Filter<SubjectDocument> = {};
      if (states !== undefined) filter.state = { $in: [...states] };
      // Documents stored before folders existed have no `groupId` field: they are outside any folder.
      if (groupId === null) filter.groupId = null;
      else if (groupId !== undefined) filter.groupId = groupId;
      const documents = await subjects
        .find(filter, options)
        .sort({ lastActivityAt: -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => subjectFromDocument(document));
    },

    async insert(subject) {
      const { id, ...rest } = subject;
      await subjects.insertOne({ _id: id, ...rest }, options);
    },

    async update(id, patch, at) {
      await normalizeSubjectVersion(subjects, id, options);
      const updated = await subjects.findOneAndUpdate(
        { _id: id },
        { $set: setOf(patch, at), $inc: { version: 1 } },
        { returnDocument: "after", ...options },
      );
      if (updated === null) throw new NotFoundError("subject", id);
      return subjectFromDocument(updated);
    },

    async refresh(id, at, activityAt) {
      const count = await countOpenPendings(collections, id, options);
      await normalizeSubjectVersion(subjects, id, options);
      const updated = await subjects.findOneAndUpdate(
        { _id: id },
        [
          {
            $set: {
              version: { $add: ["$version", 1] },
              openPendingCount: count,
              lastActivityAt:
                activityAt === null ? "$lastActivityAt" : { $max: ["$lastActivityAt", activityAt] },
              updatedAt: at,
            },
          },
        ],
        { returnDocument: "after", ...options },
      );
      if (updated === null) throw new NotFoundError("subject", id);
      return subjectFromDocument(updated);
    },

    async touch(id, at) {
      const count = await countOpenPendings(collections, id, options);
      await normalizeSubjectVersion(subjects, id, options);
      const updated = await subjects.findOneAndUpdate(
        { _id: id },
        [
          {
            $set: {
              version: {
                $cond: [{ $ne: ["$openPendingCount", count] }, { $add: ["$version", 1] }, "$version"],
              },
              openPendingCount: count,
              lastActivityAt: { $max: ["$lastActivityAt", at] },
              updatedAt: at,
            },
          },
        ],
        { returnDocument: "after", ...options },
      );
      if (updated === null) throw new NotFoundError("subject", id);
      return subjectFromDocument(updated);
    },

    async tombstonesOf(id) {
      const documents = await subjects
        .find({ state: "merged", mergedInto: id }, options)
        .sort({ _id: 1 })
        .toArray();
      return documents.map((document) => subjectFromDocument(document));
    },
  };
}
