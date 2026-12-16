/** Web Push without a network: a transport that records what it is asked to send, and a store that lives in memory. */
import type { PushSubscriptionBody } from "@wa-agent/contracts";
import {
  PushSendError,
  type PushSendOptions,
  type PushSubscriptionStore,
  type PushTransport,
  type StoredPushSubscription,
  type VapidKeyStore,
  type VapidKeys,
} from "../../src/contracts/push.js";
import { generateVapidPair } from "../../src/push/transport.js";
import { digestOf } from "../../src/store/push.js";

/** A made-up subscription: the endpoint is a reserved example address, the keys are filler of the right alphabet. */
export function fakeSubscription(name = "a"): PushSubscriptionBody {
  return {
    endpoint: `https://push.example.com/send/${name}`,
    keys: { p256dh: `BP-fake-p256dh-key-${name}-0123456789`, auth: `fake-auth-${name}-0123` },
  };
}

export interface SentPush {
  endpoint: string;
  payload: {
    id: string;
    kind: string;
    title: string;
    body: string;
    url: string;
    urgent?: boolean;
    expiresAt?: number;
    settled?: boolean;
  };
  options: PushSendOptions;
}

export class FakePushTransport implements PushTransport {
  readonly sent: SentPush[] = [];
  /** Endpoints that answer with a failure: the status of the push service, or `null` for a network failure. */
  readonly failing = new Map<string, number | null>();
  /** When set, `send` waits for it, to prove nothing waits for the push service. */
  gate: Promise<void> | null = null;

  async send(subscription: PushSubscriptionBody, payload: string, options: PushSendOptions): Promise<void> {
    if (this.gate !== null) await this.gate;
    if (this.failing.has(subscription.endpoint)) {
      throw new PushSendError(this.failing.get(subscription.endpoint) ?? null, "push send failed");
    }
    this.sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), options });
  }
}

export class MemoryPushStore implements PushSubscriptionStore {
  readonly rows = new Map<string, StoredPushSubscription>();

  async list(): Promise<StoredPushSubscription[]> {
    return [...this.rows.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  async upsert(subscription: PushSubscriptionBody, now: number, max: number): Promise<number> {
    const id = digestOf(subscription.endpoint);
    const before = this.rows.get(id);
    this.rows.set(id, {
      id,
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      createdAt: before?.createdAt ?? now,
      lastSeenAt: now,
    });
    const newest = (await this.list()).slice(0, max);
    this.rows.clear();
    for (const row of newest) this.rows.set(row.id, row);
    return this.rows.size;
  }

  async removeByEndpoint(endpoint: string): Promise<boolean> {
    return this.rows.delete(digestOf(endpoint));
  }

  async removeById(id: string): Promise<void> {
    this.rows.delete(id);
  }
}

/** A real P-256 pair made for the run (a browser refuses a public key that is not a point of the curve). Never a secret. */
export const FAKE_VAPID: VapidKeys = { ...generateVapidPair(), subject: "mailto:test@example.com" };

export const fakeVapidStore: VapidKeyStore = { load: async () => FAKE_VAPID };

export const silentLogger = {
  warns: [] as { fields: Record<string, unknown>; message: string }[],
  warn(fields: Record<string, unknown>, message: string) {
    this.warns.push({ fields, message });
  },
  error(fields: Record<string, unknown>, message: string) {
    this.warns.push({ fields, message });
  },
};
