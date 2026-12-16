/**
 * Notifications with the panel closed (Web Push). The page asks the browser for permission (only from a click of the
 * owner), subscribes this device to the browser's push service with the panel's public key, and tells the panel server
 * so; the server sends the push when something new waits and no panel window is in front (see `src/push/service.ts`).
 *
 * Nothing here is on by default: the state is read from the browser (a subscription that exists and a permission that
 * is granted), so there is no local flag that could disagree with it.
 */
import { PUSH_ROUTES, pushKeyResponseSchema } from "@wa-agent/contracts";

export type PushState =
  /** Works here and is off. */
  | "off"
  | "on"
  /** The owner said no in the browser: only the browser's own site settings can undo it. */
  | "denied"
  /** The browser has no service worker, push or notification support. */
  | "unsupported"
  /** Web Push needs https (or localhost). */
  | "insecure"
  /** iPhone and iPad only push to a web app installed on the home screen. */
  | "install-ios"
  /** The browser could not reach its push service (for example Brave with Google push messaging off). */
  | "push-service"
  /** The last try failed (the panel did not answer, the panel refused). */
  | "error";

export interface PushController {
  /** Where things stand now, from the browser. */
  state(): Promise<PushState>;
  /** Asks permission, subscribes and registers this device. Call it from a click. */
  enable(): Promise<PushState>;
  /** Forgets this device on the panel and in the browser. */
  disable(): Promise<PushState>;
  /** After the panel was reopened: registers an existing subscription again, so a server that lost it learns it. */
  refresh(): Promise<void>;
}

/** The pieces of the browser the controller touches, so a test can stand in for each. */
export interface PushEnvironment {
  isSecureContext: boolean;
  userAgent: string;
  maxTouchPoints: number;
  /** The panel runs as an installed app (home screen), not in a browser tab. */
  standalone: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  /** The registration of the panel's service worker, waiting a few seconds for it; `null` when there is none. */
  registration(): Promise<ServiceWorkerRegistration | null>;
  fetch: typeof fetch;
}

const REGISTRATION_WAIT_MS = 6000;

export function browserEnvironment(): PushEnvironment {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    isSecureContext: window.isSecureContext,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    hasNotification: "Notification" in window,
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    registration: async () => {
      if (!("serviceWorker" in navigator)) return null;
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), REGISTRATION_WAIT_MS));
      return Promise.race([navigator.serviceWorker.ready, timeout]);
    },
    fetch: (input, init) => window.fetch(input, init),
  };
}

const isApple = (env: PushEnvironment): boolean =>
  /iPhone|iPad|iPod/.test(env.userAgent) || (/Macintosh/.test(env.userAgent) && env.maxTouchPoints > 1);

/** What the environment alone decides, before any permission or subscription is looked at; `null` means "can try". */
export function blockedState(env: PushEnvironment): PushState | null {
  if (!env.isSecureContext) return "insecure";
  if (isApple(env) && !env.standalone) return "install-ios";
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification) return "unsupported";
  return null;
}

/** The key as the bytes `PushManager.subscribe` wants. */
export function keyBytes(publicKey: string): Uint8Array<ArrayBuffer> {
  const padded = publicKey
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(publicKey.length / 4) * 4, "=");
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

const sameKey = (left: ArrayBuffer | null, right: Uint8Array): boolean => {
  if (left === null) return false;
  const a = new Uint8Array(left);
  return a.length === right.length && a.every((value, index) => value === right[index]);
};

export function createPushController(env: PushEnvironment = browserEnvironment()): PushController {
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<Response> => {
    const response = await env.fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`push request failed (${response.status})`);
    return response;
  };

  // `toJSON()` also carries `expirationTime`; the panel needs only the address and the keys.
  const register = (subscription: PushSubscription) => {
    const { endpoint, keys } = subscription.toJSON();
    return call("POST", PUSH_ROUTES.subscribe.path, { endpoint, keys });
  };

  async function current(): Promise<PushSubscription | null> {
    const registration = await env.registration();
    return registration === null ? null : registration.pushManager.getSubscription();
  }

  async function state(): Promise<PushState> {
    const blocked = blockedState(env);
    if (blocked !== null) return blocked;
    if (env.permission() === "denied") return "denied";
    if (env.permission() !== "granted") return "off";
    try {
      return (await current()) === null ? "off" : "on";
    } catch {
      return "off";
    }
  }

  return {
    state,

    async enable() {
      const blocked = blockedState(env);
      if (blocked !== null) return blocked;
      // First thing: the browser only shows its question to a call made in the click that started this.
      const permission = env.permission() === "default" ? await env.requestPermission() : env.permission();
      if (permission === "denied") return "denied";
      if (permission !== "granted") return "off";
      try {
        const registration = await env.registration();
        if (registration === null) return "error";
        const { publicKey } = pushKeyResponseSchema.parse(
          await (await call("GET", PUSH_ROUTES.key.path)).json(),
        );
        const key = keyBytes(publicKey);
        let subscription = await registration.pushManager.getSubscription();
        // A subscription made for another key (the panel's keys were made again) cannot be used.
        if (subscription !== null && !sameKey(subscription.options.applicationServerKey, key)) {
          await subscription.unsubscribe();
          subscription = null;
        }
        if (subscription === null) {
          try {
            subscription = await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: key,
            });
          } catch {
            // The browser itself failed to get a subscription from its push service: nothing reached the panel.
            return "push-service";
          }
        }
        try {
          await register(subscription);
        } catch (error) {
          await subscription.unsubscribe().catch(() => undefined);
          throw error;
        }
        return "on";
      } catch {
        return "error";
      }
    },

    async disable() {
      try {
        const subscription = await current();
        if (subscription !== null) {
          await call("POST", PUSH_ROUTES.unsubscribe.path, { endpoint: subscription.endpoint }).catch(
            () => undefined,
          );
          await subscription.unsubscribe();
        }
        return "off";
      } catch {
        return "error";
      }
    },

    async refresh() {
      if ((await state()) !== "on") return;
      try {
        const subscription = await current();
        if (subscription !== null) await register(subscription);
      } catch {
        // The panel did not answer; the next time it opens tries again.
      }
    },
  };
}
