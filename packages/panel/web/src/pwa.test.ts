import { describe, expect, it, vi } from "vitest";
import { registerServiceWorker, SERVICE_WORKER_URL } from "./pwa.js";

describe("registerServiceWorker", () => {
  it("Given a browser with service workers, When registering, Then it registers the root script at the root scope, bypassing the HTTP cache", async () => {
    const register = vi.fn().mockResolvedValue({});
    await expect(registerServiceWorker({ serviceWorker: { register } })).resolves.toBe(true);
    expect(register).toHaveBeenCalledExactlyOnceWith(SERVICE_WORKER_URL, {
      scope: "/",
      updateViaCache: "none",
    });
    expect(SERVICE_WORKER_URL).toBe("/sw.js");
  });

  it("Given a browser without service workers, When registering, Then it does nothing and says so", async () => {
    await expect(registerServiceWorker({})).resolves.toBe(false);
  });

  it("Given a registration that fails, When registering, Then the panel keeps working and it says false", async () => {
    const register = vi.fn().mockRejectedValue(new Error("blocked"));
    await expect(registerServiceWorker({ serviceWorker: { register } })).resolves.toBe(false);
  });
});
