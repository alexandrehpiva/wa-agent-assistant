// Service worker of the installable panel. Chrome asks for one before it offers "Instalar app". It keeps no cache
// and answers no request itself: every fetch goes to the network exactly as without it, so no subject, message or
// file is ever stored by it, and /api/ (including the /api/stream SSE) is never touched.
//
// It also receives Web Push (see the second half of this file): a push is shown as a notification and forgotten, and a
// tap on it opens or focuses the panel. Still nothing is stored.
//
// Updating: the browser compares this file byte by byte on each visit (the server sends it with no-cache). A new
// version installs at once, takes over open pages, and removes any cache an older version could have left.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

// A fetch handler with no respondWith leaves the request to the network. Chrome on Android still looks for it.
self.addEventListener("fetch", () => {});

// ---- Web Push (notifications with the panel closed) ----
// The panel server sends a small JSON: { v, id, kind, title, body, url }. The text is the one the bell already shows.
// Nothing is stored here; a push is shown and forgotten.
const PUSH_OPEN_MESSAGE = "wa-panel-push-open";

/** True when a panel window is in front of the owner: then the server's push is a late echo and stays quiet. */
async function panelInFront() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.some((client) => client.visibilityState === "visible" && client.focused);
}

function readPush(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (data?.v !== 1 || typeof data.title !== "string" || typeof data.url !== "string") return null;
    // Only an address of the panel itself: a payload can never send a tap anywhere else.
    if (!data.url.startsWith("/") || data.url.startsWith("//")) return null;
    return data;
  } catch {
    return null;
  }
}

self.addEventListener("push", (event) => {
  const data = readPush(event);
  if (!data) return;
  event.waitUntil(
    (async () => {
      if (await panelInFront()) return;
      await self.registration.showNotification(data.title, {
        body: typeof data.body === "string" ? data.body : "",
        // The same id replaces the notification instead of stacking a second one.
        tag: typeof data.id === "string" ? data.id : undefined,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        lang: "pt-BR",
        data: { url: data.url },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url =
    event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        // The panel is already open: bring it forward and let the page go where the push points.
        open.postMessage({ type: PUSH_OPEN_MESSAGE, url });
        await open.focus();
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
