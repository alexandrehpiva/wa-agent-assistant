import type { IngestState, IngestStateRepository } from "../contracts/ports.js";
import type { Collections, IngestStateDocument } from "./collections.js";

const DOCUMENT_ID = "self_chat";

const EMPTY: IngestState = {
  lastSeq: null,
  lastBatchAt: null,
  lastError: null,
  lastErrorAt: null,
  backfilled: false,
};

function toState(document: IngestStateDocument | null): IngestState {
  if (document === null) return { ...EMPTY };
  const { _id, ...state } = document;
  return state;
}

export function createIngestStateRepository(collections: Collections): IngestStateRepository {
  const { ingestState } = collections;

  return {
    async get() {
      return toState(await ingestState.findOne({ _id: DOCUMENT_ID }));
    },

    async save(patch) {
      const updated = await ingestState.findOneAndUpdate(
        { _id: DOCUMENT_ID },
        { $set: patch, $setOnInsert: omitKeys(EMPTY, Object.keys(patch)) },
        { upsert: true, returnDocument: "after" },
      );
      return toState(updated);
    },
  };
}

function omitKeys(state: IngestState, keys: string[]): Partial<IngestState> {
  return Object.fromEntries(Object.entries(state).filter(([key]) => !keys.includes(key)));
}
