/**
 * Web Push (W3C, VAPID) of the panel: the routes the page calls to subscribe a device, what a push carries and how a
 * click on it finds its way back to the chat or to a pending item. All routes are owner only (the cookie, and an
 * accepted Origin on writes). A push carries a short title and description, never more than the bell already shows.
 */
import { z } from "zod";

export const PUSH_ROUTES = {
  /** The public VAPID key of the panel (the pair is created by the server the first time it is asked for). */
  key: { method: "GET", path: "/api/push/key" },
  /** Registers (or refreshes) the subscription of this browser. */
  subscribe: { method: "POST", path: "/api/push/subscriptions" },
  /** Forgets the subscription of this browser. */
  unsubscribe: { method: "POST", path: "/api/push/subscriptions/remove" },
  /** Tells whether a panel window is in front of the owner right now, so no push is sent to a screen he is looking at. */
  presence: { method: "POST", path: "/api/push/presence" },
} as const;

export const PUSH_LIMITS = {
  /** Devices that may be subscribed at once; past it the one that was seen least recently is dropped. */
  maxSubscriptions: 10,
  endpointMaxChars: 2048,
  keyMaxChars: 256,
  clientIdMaxChars: 64,
  /** How long a "visible" report holds without another one. The page repeats it every `presenceRefreshMs`. */
  presenceTtlMs: 60_000,
  presenceRefreshMs: 25_000,
} as const;

const base64Url = /^[A-Za-z0-9_-]+={0,2}$/;

/** A push service address: https only, no credentials, no custom port, no IP literal and no local name. */
export function isPushEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return false;
  return host.includes(".") && !host.endsWith(".local") && !host.endsWith(".localhost");
}

/** What `PushManager.subscribe()` gives back (`subscription.toJSON()`), checked before it is stored. */
export const pushSubscriptionBodySchema = z.strictObject({
  endpoint: z
    .string()
    .max(PUSH_LIMITS.endpointMaxChars)
    .refine(isPushEndpoint, "endpoint must be an https push service address"),
  // Browsers add it to `toJSON()` (null, or when the subscription expires); it is accepted and not stored.
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({
    p256dh: z.string().min(16).max(PUSH_LIMITS.keyMaxChars).regex(base64Url),
    auth: z.string().min(8).max(PUSH_LIMITS.keyMaxChars).regex(base64Url),
  }),
});
export type PushSubscriptionBody = z.infer<typeof pushSubscriptionBodySchema>;

export const pushUnsubscribeBodySchema = z.strictObject({
  endpoint: z.string().max(PUSH_LIMITS.endpointMaxChars).min(1),
});

export const pushPresenceBodySchema = z.strictObject({
  clientId: z
    .string()
    .min(1)
    .max(PUSH_LIMITS.clientIdMaxChars)
    .regex(/^[A-Za-z0-9_-]+$/),
  visible: z.boolean(),
});

export const pushKeyResponseSchema = z.object({ publicKey: z.string().min(1) });
export const pushSubscribeResponseSchema = z.object({
  ok: z.literal(true),
  devices: z.number().int().min(0),
});
export type PushKeyResponse = z.infer<typeof pushKeyResponseSchema>;

/** Where a notification leads; the same two places as the bell (`NotificationTarget` of the page). */
export type PushTarget =
  | { kind: "chat"; messageId: string | null }
  | { kind: "pending"; eventId: string; subjectId: string | null }
  /** The detail page of a notification of the bell (any kind): what a click on a notification or on its push opens. */
  | { kind: "notification"; notificationId: string };

/** The query parameter of the panel address that carries a push target (`/?push=...`). */
export const PUSH_TARGET_PARAM = "push";

const NONE = "-";

/** `chat` / `chat:<messageId>` / `pending:<eventId>:<subjectId or ->` / `notification:<id>`, each id percent-encoded. */
export function encodePushTarget(target: PushTarget): string {
  if (target.kind === "notification") return `notification:${encodeURIComponent(target.notificationId)}`;
  if (target.kind === "chat") {
    return target.messageId === null ? "chat" : `chat:${encodeURIComponent(target.messageId)}`;
  }
  const subject = target.subjectId === null ? NONE : encodeURIComponent(target.subjectId);
  return `pending:${encodeURIComponent(target.eventId)}:${subject}`;
}

/** The target of an encoded value, or `null` when it is not one (anything else is ignored). */
export function decodePushTarget(value: string | null | undefined): PushTarget | null {
  if (value === null || value === undefined || value.length > 512) return null;
  try {
    const [kind, first, second, ...rest] = value.split(":");
    if (rest.length > 0) return null;
    if (kind === "chat" && second === undefined) {
      return { kind: "chat", messageId: first === undefined ? null : decodeURIComponent(first) };
    }
    if (kind === "notification" && first !== undefined && first !== "" && second === undefined) {
      return { kind: "notification", notificationId: decodeURIComponent(first) };
    }
    if (kind === "pending" && first !== undefined && first !== "" && second !== undefined && second !== "") {
      return {
        kind: "pending",
        eventId: decodeURIComponent(first),
        subjectId: second === NONE ? null : decodeURIComponent(second),
      };
    }
  } catch {
    return null;
  }
  return null;
}

/** The query parameter that carries the id of the notification, so opening it marks the same one read in the bell. */
export const PUSH_ID_PARAM = "n";

/** The address a click on a push opens (same origin as the panel). */
export const pushOpenUrl = (target: PushTarget, id: string): string =>
  `/?${PUSH_TARGET_PARAM}=${encodeURIComponent(encodePushTarget(target))}&${PUSH_ID_PARAM}=${encodeURIComponent(id)}`;

export const PUSH_KINDS = ["message", "file", "approval", "gate", "pending", "request"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** The JSON a push carries, small on purpose (a push service accepts about 4 KB). */
export const pushPayloadSchema = z.strictObject({
  v: z.literal(1),
  /** Same id the bell uses (`msg:<id>`, `approval:<id>`, `gate:<id>`, `pending:<id>`): the notification tag. */
  id: z.string().min(1).max(200),
  kind: z.enum(PUSH_KINDS),
  title: z.string().min(1).max(120),
  body: z.string().max(200),
  url: z.string().min(1).max(600),
  /** Waits for an action and expires: the worker shows it with the strongest alert it can (stays until touched, long vibration). */
  urgent: z.boolean().optional(),
  /** Deadline of an urgent request (epoch ms), so the worker can say until when. */
  expiresAt: z.number().int().nonnegative().optional(),
  /** The request ended (answered, expired, cancelled): the notification with this id is replaced by a quiet one that closes itself. */
  settled: z.boolean().optional(),
});
export type PushPayload = z.infer<typeof pushPayloadSchema>;
