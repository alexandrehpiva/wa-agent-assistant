/**
 * The direct notifications of the assistant as the panel stores them. The Mongo implementation lives in
 * `store/notifications.ts` and the use cases in `actions/chat.ts`.
 */
import type { OwnerRequestState, PanelNotification } from "@wa-agent/contracts";

/** What is stored: the notification the bell reads, plus the digest that tells a repeat from a new one. */
export interface StoredNotification extends PanelNotification {
  /** A digest of the title, the text and the message: the same one inside the dedupe window is the same notification. */
  digest: string;
}

export interface NotificationStore {
  insert(notification: StoredNotification): Promise<void>;
  get(id: string): Promise<StoredNotification | null>;
  /** Newest first. */
  list(limit: number): Promise<StoredNotification[]>;
  /** How many direct notifications were stored at or after `since` (epoch ms), and when the oldest of them was. Urgent requests do not count: the assistant's limit is not theirs. */
  recent(since: number): Promise<{ count: number; oldestAt: number | null }>;
  /** The newest notification with this digest stored at or after `since`, if any (urgent requests are not counted: they have a key of their own). */
  findByDigest(digest: string, since: number): Promise<StoredNotification | null>;
  /** Moves an urgent request to the state it ended in; returns the notification after the change, or `null` when it is not one. */
  settleRequest(
    id: string,
    state: Exclude<OwnerRequestState, "open">,
    at: number,
  ): Promise<StoredNotification | null>;
  /** How many urgent requests still wait for the owner. */
  countOpenRequests(): Promise<number>;
  /** Forgets what is older than `before` (epoch ms). */
  deleteBefore(before: number): Promise<void>;
}

/** What the bell reads: the stored notification without the digest used only to tell a repeat. */
export function shownNotification({ digest: _digest, ...shown }: StoredNotification): PanelNotification {
  return shown;
}
