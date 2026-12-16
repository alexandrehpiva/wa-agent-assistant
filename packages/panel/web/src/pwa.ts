/** Registers the service worker that makes the panel installable. It caches nothing (see web/public/sw.js). */
export const SERVICE_WORKER_URL = "/sw.js";

export interface ServiceWorkerHost {
  serviceWorker?: Pick<ServiceWorkerContainer, "register">;
}

/** Resolves true when registered; false when the browser has no service workers or registration failed. */
export async function registerServiceWorker(host: ServiceWorkerHost = navigator): Promise<boolean> {
  if (host.serviceWorker === undefined) return false;
  try {
    // "none": the browser always asks the server for a new copy of the script, so an update is never held back.
    await host.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/", updateViaCache: "none" });
    return true;
  } catch {
    // Installing is a convenience; the panel works the same without it.
    return false;
  }
}
