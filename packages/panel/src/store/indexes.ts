import type { Collections } from "./collections.js";

/** Creates the indexes of docs/architecture.md. Safe to call at every startup. */
export async function ensureIndexes(collections: Collections): Promise<void> {
  await Promise.all([
    collections.subjects.createIndex({ state: 1, lastActivityAt: -1 }),
    collections.events.createIndex({ subjectId: 1, at: -1 }),
    collections.events.createIndex({ "pending.status": 1, at: -1 }),
    collections.events.createIndex(
      { "source.messageId": 1 },
      { unique: true, partialFilterExpression: { "source.type": "whatsapp" } },
    ),
    collections.views.createIndex({ subjectId: 1, updatedAt: -1 }),
    collections.outgoing.createIndex({ createdAt: -1 }),
    collections.settingsChanges.createIndex({ at: -1 }),
    collections.settingsChanges.createIndex({ scope: 1, at: -1 }),
  ]);
}
