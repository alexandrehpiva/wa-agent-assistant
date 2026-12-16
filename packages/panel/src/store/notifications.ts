/**
 * The direct notifications of the assistant (`notifications`): one document per notification, keyed by its own id. The
 * text is the assistant's and is shown to the owner as it is; it carries no secret, and it is forgotten after
 * `NOTIFY_LIMITS.retentionDays`.
 */
import type { OwnerRequestInfo } from "@wa-agent/contracts";
import type { Collection } from "mongodb";
import type { NotificationStore, StoredNotification } from "../contracts/notifications.js";

export interface NotificationDocument {
  _id: string;
  title?: string;
  text: string;
  messageId: string | null;
  /** The full context the assistant gave a direct notification (shown on its detail page); absent when it gave none. */
  detail?: string;
  at: number;
  digest: string;
  /** Present on an urgent request of the daemon. */
  request?: OwnerRequestInfo;
}

/** A direct notification of the assistant has no request; the filter keeps the urgent ones out of its limits. */
const DIRECT = { request: { $exists: false } } as const;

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
        collection.countDocuments({ ...DIRECT, at: { $gte: since } }),
        collection
          .find({ ...DIRECT, at: { $gte: since } })
          .sort({ at: 1 })
          .limit(1)
          .toArray(),
      ]);
      return { count, oldestAt: oldest[0]?.at ?? null };
    },

    async findByDigest(digest, since) {
      const found = await collection
        .find({ ...DIRECT, digest, at: { $gte: since } })
        .sort({ at: -1 })
        .limit(1)
        .toArray();
      const first = found[0];
      return first === undefined ? null : toStored(first);
    },

    async settleRequest(id, state, at) {
      const updated = await collection.findOneAndUpdate(
        { _id: id, "request.state": "open" },
        { $set: { "request.state": state, "request.settledAt": at } },
        { returnDocument: "after" },
      );
      return updated === null ? null : toStored(updated);
    },

    async countOpenRequests() {
      return collection.countDocuments({ "request.state": "open" });
    },

    async deleteBefore(before) {
      await collection.deleteMany({ at: { $lt: before } });
    },
  };
}
