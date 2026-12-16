import { isStrongAlert, type OwnerRequestKind } from "@wa-agent/contracts";

/** What the bell lists: one line per thing that waits for the owner, with where a click goes. */
export type NotificationKind = "message" | "file" | "approval" | "gate" | "pending" | "request";

/**
 * What makes a notification urgent: it waits for an action and expires. `expiresAt` is the deadline (epoch ms) and
 * `settled` is true once it ended (answered, expired or cancelled), so it is no longer urgent. `kind` is what it asks
 * of the owner (the closed list of the contract); absent on a request of the chat itself (an approval or a code).
 */
export interface Urgency {
  expiresAt: number;
  settled: boolean;
  kind?: OwnerRequestKind;
}

/** The id the bell lists the urgent entry of a request of the daemon under; the daemon's own key is the rest. */
export const REQUEST_ID_PREFIX = "req:";
export const requestNotificationId = (key: string): string => `${REQUEST_ID_PREFIX}${key}`;

/** A place a notification is about: the chat, at a message when one is known, or a pending item on its subject's page. */
export type NotificationPlace =
  | { kind: "chat"; messageId: string | null }
  /** A pending item, on the page of its subject (`null` = not placed in any subject yet). */
  | { kind: "pending"; eventId: string; subjectId: string | null };

/**
 * Where a click on a notification leads. Every notification of the bell leads to its own detail page (`notification`);
 * the chat and the pending item stay as targets for what is older (a push or a list stored before the page existed).
 */
export type NotificationTarget = NotificationPlace | { kind: "notification"; notificationId: string };

export interface AppNotification {
  /** Stable per source (`msg:<id>`, `approval:<id>`, `pending:<id>`): the same one never enters twice. */
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  at: number;
  read: boolean;
  target: NotificationTarget;
  /** What the notification is about (the message, the pending item), offered on its detail page; absent when it is about the chat as a whole. */
  about?: NotificationPlace;
  /** Present on what waits for an action and expires; the page shows it apart and alerts louder. */
  urgent?: Urgency;
}

/** True while an urgent notification still waits: not settled and its deadline not reached. */
export const isWaiting = (item: Pick<AppNotification, "urgent">, now: number): boolean =>
  item.urgent !== undefined && !item.urgent.settled && now < item.urgent.expiresAt;

/**
 * True while a request waits and also deserves the strong alert (see `isStrongAlert`: a decision of sending, approving
 * or a code, or a deadline within an hour). A waiting one that is not strong (a session question with a day left) is
 * only an ordinary notification of the bell, with its deadline on its page.
 */
export const isStrongWaiting = (item: Pick<AppNotification, "urgent">, now: number): boolean =>
  isWaiting(item, now) &&
  item.urgent !== undefined &&
  isStrongAlert(item.urgent.kind, item.urgent.expiresAt, now);

export interface NotificationState {
  /** Newest first. */
  items: readonly AppNotification[];
  unread: number;
}

/** The list keeps this many; the oldest go first. */
export const NOTIFICATIONS_MAX = 100;
/** Ids already seen are remembered beyond the list, so an old event replayed after a reload does not come back. */
export const SEEN_MAX = 400;
const EXCERPT_CHARS = 140;

/** One line of plain text: the markdown marks and the line breaks of a message are dropped. */
export function excerptOf(text: string): string {
  const flat = text
    .replace(/[*_`#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= EXCERPT_CHARS ? flat : `${flat.slice(0, EXCERPT_CHARS)}…`;
}

export const countUnread = (items: readonly AppNotification[]): number =>
  items.reduce((total, item) => total + (item.read ? 0 : 1), 0);

const isTarget = (value: unknown): value is NotificationTarget => {
  if (typeof value !== "object" || value === null) return false;
  const target = value as Record<string, unknown>;
  if (target.kind === "chat") return target.messageId === null || typeof target.messageId === "string";
  if (target.kind === "notification") return typeof target.notificationId === "string";
  return (
    target.kind === "pending" &&
    typeof target.eventId === "string" &&
    (target.subjectId === null || typeof target.subjectId === "string")
  );
};

const KINDS: readonly string[] = ["message", "file", "approval", "gate", "pending", "request"];

const isUrgency = (value: unknown): value is Urgency => {
  if (typeof value !== "object" || value === null) return false;
  const urgency = value as Record<string, unknown>;
  return typeof urgency.expiresAt === "number" && typeof urgency.settled === "boolean";
};

const isNotification = (value: unknown): value is AppNotification => {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    typeof item.kind === "string" &&
    KINDS.includes(item.kind) &&
    typeof item.title === "string" &&
    typeof item.body === "string" &&
    typeof item.at === "number" &&
    typeof item.read === "boolean" &&
    isTarget(item.target) &&
    (item.urgent === undefined || isUrgency(item.urgent))
  );
};

/** An item stored before the detail page existed led to its place; now it leads to the page, and the place is what it is about. */
function leadingToDetail(item: AppNotification): AppNotification {
  if (item.target.kind === "notification") return item;
  return { ...item, target: { kind: "notification", notificationId: item.id }, about: item.target };
}

export interface Persisted {
  items: AppNotification[];
  seen: string[];
}

/** Reads what was stored; anything that does not fit is dropped (a corrupt value starts an empty list). */
export function parsePersisted(raw: string | null): Persisted {
  if (raw === null) return { items: [], seen: [] };
  try {
    const value = JSON.parse(raw) as { items?: unknown; seen?: unknown };
    const items = Array.isArray(value.items) ? value.items.filter(isNotification).map(leadingToDetail) : [];
    const seen = Array.isArray(value.seen)
      ? value.seen.filter((id): id is string => typeof id === "string")
      : [];
    return {
      items: items.slice(0, NOTIFICATIONS_MAX),
      seen: [...new Set([...seen, ...items.map((item) => item.id)])].slice(-SEEN_MAX),
    };
  } catch {
    return { items: [], seen: [] };
  }
}
