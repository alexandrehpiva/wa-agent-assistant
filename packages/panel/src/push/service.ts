/**
 * Web Push of the panel. When something new waits for the owner (a request for a yes or a code, or an answer, a file
 * or a pending item that the assistant itself marked as needing his special attention: the sources and the rule of the
 * bell) and no panel window is in front of him, every subscribed device gets a notification of the system. What the
 * assistant did not mark never reaches the bell or the push.
 *
 * - A direct notification of the assistant (`wa_panel_notify`) is a source of its own: it is always worth a push, under the
 *   same presence, freshness and once-only rules.
 * - "In front" is what the page reports (`reportPresence`): visible and focused, repeated while it stays so, and it
 *   lapses by itself after `presenceTtlMs`, so a page that vanished never silences the push for long.
 * - A thing is pushed once (by the id the bell uses) and only while it is fresh: a replay after a gap in the link to the
 *   assistant, or a restart, brings no old news.
 * - Nothing here waits for a push service: sends run in the background, with a time limit, and a failure only becomes a
 *   log line that carries a status and a short digest of the device, never the endpoint or the keys.
 * - A subscription the push service says is gone (404, 410) is removed.
 */
import {
  type ChatEvent,
  type PanelNotification,
  PUSH_LIMITS,
  type PushSubscriptionBody,
} from "@wa-agent/contracts";
import type { Change } from "../contracts/bus.js";
import {
  type PendingEventReader,
  type PushPort,
  PushSendError,
  type PushSubscriptionStore,
  type PushTransport,
  type StoredPushSubscription,
  type VapidKeyStore,
} from "../contracts/push.js";
import { candidateOfChat, candidateOfNotification, candidateOfPending, type PushCandidate } from "./text.js";

export interface PushLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface PushServiceDeps {
  store: PushSubscriptionStore;
  transport: PushTransport;
  vapid: VapidKeyStore;
  readEvent: PendingEventReader;
  /** Reads one direct notification of the assistant (the bus only carries its id). */
  readNotification: (id: string) => Promise<PanelNotification | null>;
  logger: PushLogger;
  /** Asks the chat relay to look again at whether it must follow the assistant (a first device just subscribed). */
  wake(): void;
  now?: () => number;
}

/** A thing older than this when it is seen is not pushed (a replay, not news). */
export const PUSH_MAX_AGE_MS = 15 * 60_000;
const SEEN_MAX = 500;
const SEND_TIMEOUT_MS = 10_000;
/** What a push service keeps for a device that is off: a request for a yes or a code goes stale fast. */
const TTL_URGENT_SECONDS = 60 * 60;
const TTL_NORMAL_SECONDS = 6 * 60 * 60;

export function createPushService(deps: PushServiceDeps): PushPort {
  const now = deps.now ?? Date.now;
  const presence = new Map<string, number>();
  const seen = new Set<string>();
  let devices = 0;

  const setDevices = (count: number): void => {
    const first = devices === 0 && count > 0;
    devices = count;
    if (first) deps.wake();
  };

  const someoneIsLooking = (): boolean => {
    const limit = now() - PUSH_LIMITS.presenceTtlMs;
    for (const [clientId, at] of presence) {
      if (at < limit) presence.delete(clientId);
    }
    return presence.size > 0;
  };

  const remember = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return true;
  };

  async function sendTo(
    device: StoredPushSubscription,
    payload: string,
    urgent: boolean,
    ttlSeconds: number | undefined,
  ): Promise<void> {
    try {
      await deps.transport.send(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        payload,
        {
          ttlSeconds: ttlSeconds ?? (urgent ? TTL_URGENT_SECONDS : TTL_NORMAL_SECONDS),
          urgency: urgent ? "high" : "normal",
          timeoutMs: SEND_TIMEOUT_MS,
        },
      );
    } catch (error) {
      if (error instanceof PushSendError && error.gone) {
        await deps.store.removeById(device.id);
        setDevices(Math.max(0, devices - 1));
        return;
      }
      deps.logger.warn(
        { device: device.id.slice(0, 8), status: error instanceof PushSendError ? error.statusCode : null },
        "push not delivered",
      );
    }
  }

  async function deliver(item: PushCandidate): Promise<void> {
    const payload = JSON.stringify(item.payload);
    const subscriptions = await deps.store.list();
    setDevices(subscriptions.length);
    await Promise.all(subscriptions.map((device) => sendTo(device, payload, item.urgent, item.ttlSeconds)));
  }

  function dispatch(item: PushCandidate): void {
    if (devices === 0 || !remember(item.dedupeKey ?? item.payload.id)) return;
    if (now() - item.at > PUSH_MAX_AGE_MS || someoneIsLooking()) return;
    deliver(item).catch((error: unknown) => {
      deps.logger.error({ error: error instanceof Error ? error.name : "unknown" }, "push dispatch failed");
    });
  }

  return {
    publicKey: async () => (await deps.vapid.load()).publicKey,

    async subscribe(subscription: PushSubscriptionBody) {
      const count = await deps.store.upsert(subscription, now(), PUSH_LIMITS.maxSubscriptions);
      setDevices(count);
      return count;
    },

    async unsubscribe(endpoint) {
      const removed = await deps.store.removeByEndpoint(endpoint);
      setDevices((await deps.store.list()).length);
      return removed;
    },

    reportPresence(clientId, visible) {
      if (visible) presence.set(clientId, now());
      else presence.delete(clientId);
    },

    hasSubscribers: () => devices > 0,

    onChatEvent(event: ChatEvent) {
      if (devices === 0) return;
      const item = candidateOfChat(event);
      if (item !== null) dispatch(item);
    },

    onChange(change: Change) {
      if (devices === 0) return;
      if (change.type === "notification") {
        deps
          .readNotification(change.notificationId)
          .then((notification) => {
            if (notification !== null) dispatch(candidateOfNotification(notification));
          })
          .catch((error: unknown) => {
            deps.logger.error(
              { error: error instanceof Error ? error.name : "unknown" },
              "push notification read failed",
            );
          });
        return;
      }
      if (change.type !== "event") return;
      deps
        .readEvent(change.eventId)
        .then((event) => {
          const item = event === null ? null : candidateOfPending(event, now());
          if (item !== null) dispatch(item);
        })
        .catch((error: unknown) => {
          deps.logger.error(
            { error: error instanceof Error ? error.name : "unknown" },
            "push pending read failed",
          );
        });
    },

    async start() {
      setDevices((await deps.store.list()).length);
    },
  };
}
