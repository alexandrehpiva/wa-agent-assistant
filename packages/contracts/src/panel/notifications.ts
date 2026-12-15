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
} as const;

export const NOTIFY_LIMITS = {
  /** The optional heading, shown instead of the default one. */
  title: 80,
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
});
export type NotifyInput = z.infer<typeof notifyInputSchema>;

/** A stored notification as the bell reads it. `messageId` is `null` for one with no message behind it. */
export const panelNotificationSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(NOTIFY_LIMITS.title).optional(),
  text: z.string().min(1).max(NOTIFY_LIMITS.text),
  messageId: chatIdSchema.nullable(),
  at: epochMsSchema,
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
