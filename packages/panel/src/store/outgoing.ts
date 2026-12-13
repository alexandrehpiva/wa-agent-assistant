import type { OutgoingRepository } from "../contracts/ports.js";
import type { Collections } from "./collections.js";
import { newId, type OutgoingDocument, outgoingFromDocument } from "./documents.js";

export function createOutgoingRepository(collections: Collections, now: () => number): OutgoingRepository {
  const { outgoing } = collections;

  return {
    async create(input) {
      const document: OutgoingDocument = { ...input, _id: newId(), createdAt: now() };
      await outgoing.insertOne(document);
      return outgoingFromDocument(document);
    },

    async list(limit) {
      const documents = await outgoing.find().sort({ createdAt: -1, _id: -1 }).limit(limit).toArray();
      return documents.map((document) => outgoingFromDocument(document));
    },
  };
}
