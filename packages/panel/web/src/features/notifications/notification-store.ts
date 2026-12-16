import {
  type AppNotification,
  countUnread,
  NOTIFICATIONS_MAX,
  type NotificationState,
  type Persisted,
  parsePersisted,
  SEEN_MAX,
} from "./notification-model.js";

const STORAGE_KEY = "wa-panel-notifications";

export interface NotificationStore {
  /** Adds one; `false` when that id was already seen (nothing changes). `read` is for what the owner is looking at. */
  add(notification: Omit<AppNotification, "read">, options?: { read?: boolean }): boolean;
  markRead(id: string): void;
  /** An urgent request ended (answered, expired or cancelled): it is read and no longer urgent. Does nothing for any other id. */
  settle(id: string): void;
  markAllRead(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): NotificationState;
}

function readStorage(): Persisted {
  try {
    return parsePersisted(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return { items: [], seen: [] };
  }
}

function writeStorage(items: readonly AppNotification[], seen: readonly string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ items, seen }));
  } catch {
    // Storage is full or blocked: the list lives in memory only.
  }
}

/**
 * The list of notifications and which ones were read, kept in the browser (local storage), at most `NOTIFICATIONS_MAX`.
 * Another tab's writes are followed through the `storage` event, so two open tabs agree on what is read.
 */
export function createNotificationStore(): NotificationStore {
  const listeners = new Set<() => void>();
  const loaded = readStorage();
  let items = loaded.items;
  let seen = loaded.seen;
  let snapshot: NotificationState = { items, unread: countUnread(items) };

  const commit = (persist: boolean) => {
    snapshot = { items, unread: countUnread(items) };
    if (persist) writeStorage(items, seen);
    for (const listener of listeners) listener();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEY) return;
      const next = readStorage();
      items = next.items;
      seen = next.seen;
      commit(false);
    });
  }

  return {
    add(notification, options) {
      if (seen.includes(notification.id)) return false;
      seen = [...seen, notification.id].slice(-SEEN_MAX);
      items = [{ ...notification, read: options?.read === true }, ...items].slice(0, NOTIFICATIONS_MAX);
      commit(true);
      return true;
    },
    markRead(id) {
      if (!items.some((item) => item.id === id && !item.read)) return;
      items = items.map((item) => (item.id === id ? { ...item, read: true } : item));
      commit(true);
    },
    settle(id) {
      const found = items.find((item) => item.id === id);
      if (found?.urgent === undefined || (found.urgent.settled && found.read)) return;
      items = items.map((item) =>
        item.id === id && item.urgent !== undefined
          ? { ...item, read: true, urgent: { ...item.urgent, settled: true } }
          : item,
      );
      commit(true);
    },
    markAllRead() {
      if (snapshot.unread === 0) return;
      items = items.map((item) => (item.read ? item : { ...item, read: true }));
      commit(true);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
  };
}
