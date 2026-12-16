/**
 * Direct notifications: what the assistant (or a work session through the same tool) sends to the owner's bell and
 * push on purpose, with no chat message behind it or with one it points at. They are stored by the panel server, so the
 * bell of every device and every tab, also one that opens later, lists them once under a stable id.
 *
 * `POST /api/agent/notifications` is for the agent token; `GET /api/notifications` is for the owner.
 */
import { z } from "zod";
import { chatIdSchema, epochMsSchema } from "../chat/constants.js";
import { PANEL_LIMITS } from "./domain.js";

export const NOTIFICATION_ROUTES = {
  create: { method: "POST", path: "/api/agent/notifications" },
  list: { method: "GET", path: "/api/notifications" },
  /** The daemon opens an urgent request that waits for the owner and expires (see `ownerRequestOpenSchema`). */
  requestOpen: { method: "POST", path: "/api/agent/owner-requests" },
  /** The daemon closes it: answered, expired or cancelled. */
  requestSettle: { method: "POST", path: "/api/agent/owner-requests/settle" },
} as const;

export const NOTIFY_LIMITS = {
  /** The optional heading, shown instead of the default one. */
  title: 80,
  /** The optional full context of a direct notification, shown on its detail page. */
  detail: 4000,
  /** The reason or text of the notification: one short line. */
  text: PANEL_LIMITS.attentionReason * 2,
  /** At most this many notifications in any `windowSec` seconds; one more is refused with `rate_limited`. */
  perWindow: 3,
  windowSec: 60,
  /** The same title and text (and the same message) inside this time is the same notification, not a new one. */
  dedupeSec: 10 * 60,
  /** What the list returns at most, and how long a notification is kept. */
  listMax: 50,
  retentionDays: 14,
} as const;

/** The body of `POST /api/agent/notifications` and the input of the tool `wa_panel_notify`. */
export const notifyInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(NOTIFY_LIMITS.title).optional(),
  text: z.string().trim().min(1).max(NOTIFY_LIMITS.text),
  /** A message of the chat; the notification opens it. Absent: the notification opens the chat. */
  messageId: chatIdSchema.optional(),
  /** The full context the owner reads when he opens the notification: what it is, who asked, the exact text, what it affects. */
  detail: z.string().trim().min(1).max(NOTIFY_LIMITS.detail).optional(),
});
export type NotifyInput = z.infer<typeof notifyInputSchema>;

/**
 * What the owner is asked to do. A closed list, never read from text: `approval` (a yes or a no to an action),
 * `group_send` (confirm a send in a group), `code` (type the authenticator code), `question` (a question of a work
 * session), `card` (any other card of the daemon: a watch, a reply to send, a release, a resend).
 */
export const OWNER_REQUEST_KINDS = ["approval", "group_send", "code", "question", "card"] as const;
export type OwnerRequestKind = (typeof OWNER_REQUEST_KINDS)[number];

/**
 * Up to this much time left, a request of any kind is urgent for the owner: the strong alert (red banner, alarm, long
 * vibration, push that stays) is worth it. A request with more time left (a question of a work session lasts a day)
 * only waits in the bell, as an ordinary unread notification.
 */
export const STRONG_ALERT_WINDOW_MS = 60 * 60_000;

/** The kinds whose answer is always a decision of the owner on something that is about to happen, whatever the deadline. */
const ALWAYS_STRONG_KINDS: readonly OwnerRequestKind[] = ["approval", "group_send", "code"];

/**
 * Whether a request that waits for the owner deserves the strong alert at `now`: it is a decision of sending, approving
 * or a code, or its deadline is within `STRONG_ALERT_WINDOW_MS`. `kind` absent is a request of the chat itself (an
 * approval or a code), always strong. The same rule serves the panel (banner, alarm) and the push of the server.
 */
export function isStrongAlert(kind: OwnerRequestKind | undefined, expiresAt: number, now: number): boolean {
  if (kind === undefined || ALWAYS_STRONG_KINDS.includes(kind)) return true;
  return expiresAt - now <= STRONG_ALERT_WINDOW_MS;
}

/** How a request that waited for the owner ended. `open` is the only state in which it still waits. */
export const OWNER_REQUEST_STATES = ["open", "answered", "expired", "cancelled"] as const;
export type OwnerRequestState = (typeof OWNER_REQUEST_STATES)[number];

export const OWNER_REQUEST_LIMITS = {
  /** The stable id the daemon gives a request (an id of its own, never a code or a token). */
  keyMax: 100,
  /** Requests that may wait at once; one more is refused with `rate_limited`. */
  maxOpen: 30,
} as const;

export const ownerRequestKeySchema = z
  .string()
  .min(1)
  .max(OWNER_REQUEST_LIMITS.keyMax)
  .regex(/^[A-Za-z0-9._:-]+$/);

/**
 * The body of `POST /api/agent/owner-requests`: something the daemon asked the owner (on WhatsApp, where it cannot
 * notify him) and that expires. `text` is one short line written by the daemon (what it is about, never a code or a
 * secret) and `expiresAt` is the deadline in epoch ms. Opening the same `key` again changes nothing.
 */
export const ownerRequestOpenSchema = z.strictObject({
  key: ownerRequestKeySchema,
  kind: z.enum(OWNER_REQUEST_KINDS),
  text: z.string().trim().min(1).max(NOTIFY_LIMITS.text),
  expiresAt: epochMsSchema,
});
export type OwnerRequestOpen = z.infer<typeof ownerRequestOpenSchema>;

/** The body of `POST /api/agent/owner-requests/settle`. */
export const ownerRequestSettleSchema = z.strictObject({
  key: ownerRequestKeySchema,
  state: z.enum(["answered", "expired", "cancelled"]),
});
export type OwnerRequestSettle = z.infer<typeof ownerRequestSettleSchema>;

export const ownerRequestSettleReceiptSchema = z.object({ ok: z.literal(true), found: z.boolean() });
export type OwnerRequestSettleReceipt = z.infer<typeof ownerRequestSettleReceiptSchema>;

/** The request a notification stands for; only an urgent notification carries it. */
export const ownerRequestInfoSchema = z.object({
  key: ownerRequestKeySchema,
  kind: z.enum(OWNER_REQUEST_KINDS),
  expiresAt: epochMsSchema,
  state: z.enum(OWNER_REQUEST_STATES),
  settledAt: epochMsSchema.nullable(),
});
export type OwnerRequestInfo = z.infer<typeof ownerRequestInfoSchema>;

/** A stored notification as the bell reads it. `messageId` is `null` for one with no message behind it. */
export const panelNotificationSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(NOTIFY_LIMITS.title).optional(),
  text: z.string().min(1).max(NOTIFY_LIMITS.text),
  messageId: chatIdSchema.nullable(),
  /** The full context the assistant gave a direct notification; absent when it gave none. */
  detail: z.string().min(1).max(NOTIFY_LIMITS.detail).optional(),
  at: epochMsSchema,
  /** Present on an urgent request of the daemon (it waits for the owner and expires). */
  request: ownerRequestInfoSchema.optional(),
});
export type PanelNotification = z.infer<typeof panelNotificationSchema>;

/** What the tool answers: the id and whether it repeated one already sent (so nothing new went out). */
export const notifyReceiptSchema = z.object({
  notification: z.object({ id: z.string().min(1).max(128), at: epochMsSchema }),
  duplicate: z.boolean(),
});
export type NotifyReceipt = z.infer<typeof notifyReceiptSchema>;

export const notificationsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(NOTIFY_LIMITS.listMax).optional(),
});
export type NotificationsQuery = z.infer<typeof notificationsQuerySchema>;
export const notificationsResponseSchema = z.object({ notifications: z.array(panelNotificationSchema) });
export type NotificationsResponse = z.infer<typeof notificationsResponseSchema>;
