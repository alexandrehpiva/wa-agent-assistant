/**
 * The direct notifications of the assistant (`notifications`): one document per notification, keyed by its own id. The
 * text is the assistant's and is shown to the owner as it is; it carries no secret, and it is forgotten after
 * `NOTIFY_LIMITS.retentionDays`.
 */
import type { Collection } from "mongodb";
import type { NotificationStore, StoredNotification } from "../contracts/notifications.js";

export interface NotificationDocument {
  _id: string;
  title?: string;
  text: string;
  messageId: string | null;
  at: number;
  digest: string;
}

const toStored = ({ _id, ...rest }: NotificationDocument): StoredNotification => ({ id: _id, ...rest });

export function createNotificationStore(collection: Collection<NotificationDocument>): NotificationStore {
  return {
    async insert({ id, ...rest }) {
      await collection.insertOne({ _id: id, ...rest });
    },

    async get(id) {
      const found = await collection.findOne({ _id: id });
      return found === null ? null : toStored(found);
    },

    async list(limit) {
      return (await collection.find({}).sort({ at: -1, _id: -1 }).limit(limit).toArray()).map(toStored);
    },

    async recent(since) {
      const [count, oldest] = await Promise.all([
        collection.countDocuments({ at: { $gte: since } }),
        collection
          .find({ at: { $gte: since } })
          .sort({ at: 1 })
          .limit(1)
          .toArray(),
      ]);
      return { count, oldestAt: oldest[0]?.at ?? null };
    },

    async findByDigest(digest, since) {
      const found = await collection
        .find({ digest, at: { $gte: since } })
        .sort({ at: -1 })
        .limit(1)
        .toArray();
      const first = found[0];
      return first === undefined ? null : toStored(first);
    },

    async deleteBefore(before) {
      await collection.deleteMany({ at: { $lt: before } });
    },
  };
}
