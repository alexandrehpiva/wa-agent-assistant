import type { Db } from "mongodb";
import type { Repositories } from "../contracts/ports.js";
import { createCorrectionRepository } from "./classifier-corrections.js";
import { collectionsOf } from "./collections.js";
import { createEventRepository } from "./events.js";
import { ensureIndexes } from "./indexes.js";
import { createIngestStateRepository } from "./ingest-state.js";
import { createOutgoingRepository } from "./outgoing.js";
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
