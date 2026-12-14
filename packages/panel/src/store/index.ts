import type { Db } from "mongodb";
import type { Repositories } from "../contracts/ports.js";
import type { PushSubscriptionStore } from "../contracts/push.js";
import { createCorrectionRepository } from "./classifier-corrections.js";
import { collectionsOf } from "./collections.js";
import { COLLECTIONS } from "./documents.js";
import { createEventRepository } from "./events.js";
import { ensureIndexes } from "./indexes.js";
import { createIngestStateRepository } from "./ingest-state.js";
import { createOutgoingRepository } from "./outgoing.js";
import { createPushSubscriptionStore, type PushSubscriptionDocument } from "./push.js";
import { createSettingsRepository } from "./settings.js";
import { createSubjectRepository } from "./subjects.js";
import { createViewRepository } from "./views.js";

export { connectMongo, DATABASE_NAME, type MongoConnection } from "./connection.js";
export { NotFoundError } from "./documents.js";
export { createOrganizeStore } from "./organize.js";

export interface RepositoryOptions {
  /** Clock in epoch ms; tests inject a fixed one. */
  now?: () => number;
}

/** The store of the devices subscribed to Web Push, with its index. */
export async function createMongoPushStore(db: Db): Promise<PushSubscriptionStore> {
  const collection = db.collection<PushSubscriptionDocument>(COLLECTIONS.pushSubscriptions);
  await collection.createIndex({ lastSeenAt: -1 });
  return createPushSubscriptionStore(collection);
}

/** Builds the Mongo repositories and creates the indexes. */
export async function createMongoRepositories(
  db: Db,
  options: RepositoryOptions = {},
): Promise<Repositories> {
  const now = options.now ?? Date.now;
  const collections = collectionsOf(db);
  await ensureIndexes(collections);
  return {
    subjects: createSubjectRepository(collections, now),
    events: createEventRepository(collections, now),
    views: createViewRepository(collections, now),
    outgoing: createOutgoingRepository(collections, now),
    ingest: createIngestStateRepository(collections),
    settings: createSettingsRepository(collections, now),
    corrections: createCorrectionRepository(collections),
  };
}
