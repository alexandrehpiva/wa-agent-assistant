import type { ClientSession } from "mongodb";
import type { SubjectState } from "../contracts/domain.js";
import type { GroupStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { type GroupDocument, groupFromDocument, NotFoundError, toDocument } from "./documents.js";
import { sessionOptions } from "./versioning.js";

const LIVE_STATES: SubjectState[] = ["open", "closed"];

export function createGroupStore(collections: Collections, session: ClientSession | undefined): GroupStore {
  const { groups, subjects } = collections;
  const options = sessionOptions(session);

  return {
    async get(id) {
      const document = await groups.findOne({ _id: id }, options);
      return document === null ? null : groupFromDocument(document);
    },

    async list(state) {
      const documents = await groups
        .find(state === undefined ? {} : { state }, options)
        .sort({ order: 1, createdAt: 1, _id: 1 })
        .toArray();
      return documents.map((document) => groupFromDocument(document));
    },

    async highestOrder() {
      const top = await groups.find({}, options).sort({ order: -1 }).limit(1).toArray();
      return top[0]?.order ?? null;
    },

    async insert(group) {
      await groups.insertOne(toDocument(group), options);
    },

    async update(id, patch, at) {
      const set: Partial<GroupDocument> = { updatedAt: at };
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.titleBy !== undefined) set.titleBy = patch.titleBy;
      if (patch.description !== undefined) set.description = patch.description;
      if (patch.color !== undefined) set.color = patch.color;
      if (patch.order !== undefined) set.order = patch.order;
      if (patch.state !== undefined) set.state = patch.state;
      if (patch.locked !== undefined) set.locked = patch.locked;
      const updated = await groups.findOneAndUpdate(
        { _id: id },
        { $set: set, $inc: { version: 1 } },
        { returnDocument: "after", ...options },
      );
      if (updated === null) throw new NotFoundError("group", id);
      return groupFromDocument(updated);
    },

    liveSubjectCount: (groupId) => subjects.countDocuments({ groupId, state: { $in: LIVE_STATES } }, options),

    async liveSubjectCounts() {
      const rows = await subjects
        .aggregate<{ _id: string; count: number }>(
          [
            { $match: { groupId: { $type: "string" }, state: { $in: LIVE_STATES } } },
            { $group: { _id: "$groupId", count: { $sum: 1 } } },
          ],
          options,
        )
        .toArray();
      return Object.fromEntries(rows.map((row) => [row._id, row.count]));
    },
  };
}
