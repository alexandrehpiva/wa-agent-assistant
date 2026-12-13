import type { Db, MongoClient } from "mongodb";
import type { OrganizeData, OrganizeStore } from "../contracts/organize.js";
import { type Collections, collectionsOf } from "./collections.js";
import { newId } from "./documents.js";
import { createChangeStore } from "./organize-changes.js";
import { createEventStore } from "./organize-events.js";
import { createGroupStore } from "./organize-groups.js";
import { AGENT_STEPS_GUARD, createGuardStore, PROPOSALS_GUARD } from "./organize-guards.js";
import { createProposalStore } from "./organize-proposals.js";
import { createSubjectStore } from "./organize-subjects.js";

function dataOf(collections: Collections, session: Parameters<typeof createGroupStore>[1]): OrganizeData {
  return {
    newId,
    guards: createGuardStore(collections, session),
    groups: createGroupStore(collections, session),
    subjects: createSubjectStore(collections, session),
    events: createEventStore(collections, session),
    changes: createChangeStore(collections, session),
    proposals: createProposalStore(collections, session),
  };
}

/** Thrown inside a transaction to abort it after a preview; carries what the preview computed. */
class PreviewAbort<T> extends Error {
  constructor(readonly result: T) {
    super("preview transaction aborted on purpose");
    this.name = "PreviewAbort";
  }
}

/**
 * The organization store over MongoDB. A transaction needs a replica set (the compose service is a single-node one);
 * `withTransaction` retries the whole function on a transient error, so `work` must not have effects outside the
 * data it is handed (the use cases publish on the bus after the transaction returns).
 */
export function createOrganizeStore(client: MongoClient, db: Db): OrganizeStore {
  const collections = collectionsOf(db);

  // The guard document must exist before concurrent transactions write it: two upserts that both create it would
  // collide on the unique `_id`. Created once, outside any transaction; a failure is retried by the next call.
  let guardsReady: Promise<unknown> | null = null;
  const ensureGuards = (): Promise<unknown> => {
    guardsReady ??= Promise.all(
      [AGENT_STEPS_GUARD, PROPOSALS_GUARD].map((guard) =>
        collections.guards.updateOne({ _id: guard }, { $setOnInsert: { count: 0 } }, { upsert: true }),
      ),
    ).catch((error: unknown) => {
      guardsReady = null;
      throw error;
    });
    return guardsReady;
  };

  return {
    read: dataOf(collections, undefined),

    async transaction<T>(work: (data: OrganizeData) => Promise<T>): Promise<T> {
      await ensureGuards();
      return client.withSession((session) =>
        session.withTransaction(() => work(dataOf(collections, session))),
      );
    },

    async preview<T>(work: (data: OrganizeData) => Promise<T>): Promise<T> {
      await ensureGuards();
      try {
        await client.withSession((session) =>
          session.withTransaction(async () => {
            throw new PreviewAbort(await work(dataOf(collections, session)));
          }),
        );
      } catch (error) {
        if (error instanceof PreviewAbort) return error.result as T;
        throw error;
      }
      throw new Error("the preview transaction was not aborted");
    },
  };
}
