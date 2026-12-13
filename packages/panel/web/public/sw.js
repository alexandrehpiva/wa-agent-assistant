// Service worker of the installable panel. Chrome asks for one before it offers "Instalar app". It keeps no cache
// and answers no request itself: every fetch goes to the network exactly as without it, so no subject, message or
// file is ever stored by it, and /api/ (including the /api/stream SSE) is never touched.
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
