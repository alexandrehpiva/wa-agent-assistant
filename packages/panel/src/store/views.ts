import type { View } from "../contracts/domain.js";
import type { ViewRepository } from "../contracts/ports.js";
import type { Collections } from "./collections.js";
import { fromDocument, NotFoundError, newId, type ViewDocument } from "./documents.js";

export function createViewRepository(collections: Collections, now: () => number): ViewRepository {
  const { views } = collections;

  return {
    /** Listings leave `body` out (it is returned as an empty string); `get` returns the whole view. */
    async list({ subjectId, limit }) {
      const filter = subjectId === undefined ? {} : { subjectId };
      const documents = await views
        .find(filter, { projection: { body: 0 } })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => fromDocument<View>({ ...document, body: "" }));
    },

    async get(id) {
      const document = await views.findOne({ _id: id });
      return document === null ? null : fromDocument<View>(document);
    },

    async create(input) {
      const stamp = now();
      const document: ViewDocument = { ...input, _id: newId(), createdAt: stamp, updatedAt: stamp };
      await views.insertOne(document);
      return fromDocument<View>(document);
    },

    async update(id, patch) {
      const set: Partial<ViewDocument> = { updatedAt: now() };
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.body !== undefined) set.body = patch.body;
      const updated = await views.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: "after" });
      if (updated === null) throw new NotFoundError("view", id);
      return fromDocument<View>(updated);
    },
  };
}
