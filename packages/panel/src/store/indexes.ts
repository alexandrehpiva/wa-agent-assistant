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
    collections.groups.createIndex({ state: 1, order: 1, createdAt: 1 }),
    collections.changes.createIndex({ at: -1 }),
    collections.changes.createIndex({ subjectIds: 1, at: -1 }),
    collections.changes.createIndex({ groupIds: 1, at: -1 }),
    collections.changes.createIndex(
      { batchId: 1 },
      { partialFilterExpression: { batchId: { $type: "string" } } },
    ),
    collections.changes.createIndex({ actor: 1, at: -1 }),
    collections.changes.createIndex({ "target.kind": 1, "target.id": 1, at: 1 }),
    collections.changes.createIndex({ affectedEventIds: 1, at: 1 }),
    collections.changes.createIndex(
      { causedBy: 1 },
      { partialFilterExpression: { causedBy: { $type: "string" } } },
    ),
    collections.proposals.createIndex({ state: 1, createdAt: -1 }),
    collections.settingsChanges.createIndex({ at: -1 }),
    collections.settingsChanges.createIndex({ scope: 1, at: -1 }),
    collections.classifierCorrections.createIndex({ "turnWindow.to": 1 }),
  ]);
}
