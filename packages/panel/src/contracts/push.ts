/**
 * Web Push as the panel sees it: what is stored per device, the transport that talks to the browser's push service,
 * and the port the HTTP routes and the chat relay use. Types only; the implementations live in `push/` and `store/`.
 */
import type { ChatEvent, PushSubscriptionBody } from "@wa-agent/contracts";
import type { Change } from "./bus.js";
import type { PanelEvent } from "./domain.js";

/** One subscribed browser. The endpoint and the keys are secrets of the owner: they never reach a log or a response. */
export interface StoredPushSubscription {
  /** A digest of the endpoint (never the endpoint itself): how logs and tests name a device. */
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface PushSubscriptionStore {
  list(): Promise<StoredPushSubscription[]>;
  /** Adds or refreshes the subscription of an endpoint; past `max` devices the least recently seen one goes. Returns how many remain. */
  upsert(subscription: PushSubscriptionBody, now: number, max: number): Promise<number>;
  /** By endpoint; returns whether one was removed. */
  removeByEndpoint(endpoint: string): Promise<boolean>;
  removeById(id: string): Promise<void>;
}

export type PushUrgency = "very-low" | "low" | "normal" | "high";

export interface PushSendOptions {
  /** Seconds the push service keeps the message for a device that is off. */
  ttlSeconds: number;
  urgency: PushUrgency;
  timeoutMs: number;
}

/** A failure of the push service. `statusCode` is its HTTP status, or `null` for a network failure. */
export class PushSendError extends Error {
  constructor(
    readonly statusCode: number | null,
    message: string,
  ) {
    super(message);
    this.name = "PushSendError";
  }

  /** The subscription no longer exists (the browser dropped it): it is removed. */
  get gone(): boolean {
    return this.statusCode === 404 || this.statusCode === 410;
  }
}

/** Sends one encrypted message to one subscription; rejects with a `PushSendError`. */
export interface PushTransport {
  send(subscription: PushSubscriptionBody, payload: string, options: PushSendOptions): Promise<void>;
}

/** The VAPID pair of the panel. The private half stays in the state directory (mode 0600). */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  /** `mailto:` or `https:` address the push service may use to reach the operator. */
  subject: string;
}

export interface VapidKeyStore {
  /** Reads the pair, creating it on the first call. */
  load(): Promise<VapidKeys>;
}

/** What the HTTP routes and the chat relay use. */
export interface PushPort {
  publicKey(): Promise<string>;
  subscribe(subscription: PushSubscriptionBody): Promise<number>;
  unsubscribe(endpoint: string): Promise<boolean>;
  /** A panel window is (or stopped being) in front of the owner. */
  reportPresence(clientId: string, visible: boolean): void;
  /** True while at least one device is subscribed: the relay then follows the assistant even with no browser open. */
  hasSubscribers(): boolean;
  /** An event of the assistant's chat, from the relay. Never throws and never waits for the push service. */
  onChatEvent(event: ChatEvent): void;
  /** A change on the bus; a new open pending item becomes a push. Never throws. */
  onChange(change: Change): void;
  /** Counts the subscriptions already stored, so the relay knows whether to follow the assistant. */
  start(): Promise<void>;
}

/** Reads one event (for the pending items). */
export type PendingEventReader = (id: string) => Promise<PanelEvent | null>;
