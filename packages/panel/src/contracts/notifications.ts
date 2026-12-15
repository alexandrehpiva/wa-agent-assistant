/**
 * The direct notifications of the assistant as the panel stores them. The Mongo implementation lives in
 * `store/notifications.ts` and the use cases in `actions/chat.ts`.
 */
import type { PanelNotification } from "@wa-agent/contracts";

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
  /** How many were stored at or after `since` (epoch ms), and when the oldest of them was. */
  recent(since: number): Promise<{ count: number; oldestAt: number | null }>;
  /** The newest notification with this digest stored at or after `since`, if any. */
  findByDigest(digest: string, since: number): Promise<StoredNotification | null>;
  /** Forgets what is older than `before` (epoch ms). */
  deleteBefore(before: number): Promise<void>;
}

/** What the bell reads: the stored notification without the digest used only to tell a repeat. */
export function shownNotification({ digest: _digest, ...shown }: StoredNotification): PanelNotification {
  return shown;
}
