/**
 * The devices subscribed to Web Push (`push_subscriptions`): one document per endpoint, keyed by a digest of it. The
 * endpoint and the keys are secrets of the owner (anyone holding them could push to his device), so they live only
 * here, behind the database credentials, and no log or response repeats them.
 */
import { createHash } from "node:crypto";
import type { PushSubscriptionBody } from "@wa-agent/contracts";
import type { Collection } from "mongodb";
import type { PushSubscriptionStore, StoredPushSubscription } from "../contracts/push.js";

export interface PushSubscriptionDocument {
  _id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: number;
  lastSeenAt: number;
}

export const digestOf = (endpoint: string): string => createHash("sha256").update(endpoint).digest("hex");

export function createPushSubscriptionStore(
  collection: Collection<PushSubscriptionDocument>,
): PushSubscriptionStore {
  const toStored = ({ _id, ...rest }: PushSubscriptionDocument): StoredPushSubscription => ({
    id: _id,
    ...rest,
  });
  return {
    async list() {
      return (await collection.find({}).sort({ lastSeenAt: -1 }).toArray()).map(toStored);
    },

    async upsert(subscription: PushSubscriptionBody, now, max) {
      const _id = digestOf(subscription.endpoint);
      await collection.updateOne(
        { _id },
        {
          $set: {
            endpoint: subscription.endpoint,
            p256dh: subscription.keys.p256dh,
            auth: subscription.keys.auth,
            lastSeenAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true },
      );
      const keep = await collection
        .find({}, { projection: { _id: 1 } })
        .sort({ lastSeenAt: -1, _id: 1 })
        .limit(max)
        .toArray();
      const kept = new Set(keep.map((document) => document._id));
      await collection.deleteMany({ _id: { $nin: [...kept] } });
      return kept.size;
    },

    async removeByEndpoint(endpoint) {
      return (await collection.deleteOne({ _id: digestOf(endpoint) })).deletedCount > 0;
    },

    async removeById(id) {
      await collection.deleteOne({ _id: id });
    },
  };
}
