import { type Proposal, ProposalState } from "@wa-agent/contracts";
import type { ClientSession } from "mongodb";
import type { ProposalStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { fromDocument, toDocument } from "./documents.js";
import { sessionOptions } from "./versioning.js";

export function createProposalStore(
  collections: Collections,
  session: ClientSession | undefined,
): ProposalStore {
  const { proposals } = collections;
  const options = sessionOptions(session);

  return {
    async insert(proposal) {
      await proposals.insertOne(toDocument(proposal), options);
    },

    async get(id) {
      const document = await proposals.findOne({ _id: id }, options);
      return document === null ? null : fromDocument<Proposal>(document);
    },

    async list({ state, limit }) {
      const documents = await proposals
        .find(state === undefined ? {} : { state }, options)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => fromDocument<Proposal>(document));
    },

    countPending: () => proposals.countDocuments({ state: ProposalState.Pending }, options),

    async decide(id, { state, at, appliedBatchId, skippedSteps }) {
      const updated = await proposals.findOneAndUpdate(
        { _id: id, state: ProposalState.Pending },
        {
          $set: {
            state,
            decidedAt: at,
            appliedBatchId,
            ...(skippedSteps === undefined ? {} : { skippedSteps: [...skippedSteps] }),
          },
        },
        { returnDocument: "after", ...options },
      );
      return updated === null ? null : fromDocument<Proposal>(updated);
    },
  };
}
