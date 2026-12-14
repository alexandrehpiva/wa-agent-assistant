import { PUSH_ROUTES } from "@wa-agent/contracts";
import { describe, expect, it, vi } from "vitest";
import { createPushController, keyBytes, type PushEnvironment } from "./push-controller.js";

const PUBLIC_KEY = "BAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A";
const ENDPOINT = "https://push.example.com/send/device-1";

function fakeSubscription(key: Uint8Array = keyBytes(PUBLIC_KEY)) {
  return {
    endpoint: ENDPOINT,
    options: { applicationServerKey: key.buffer },
    toJSON: () => ({
      endpoint: ENDPOINT,
      keys: { p256dh: "BP-fake-p256dh-0123456789", auth: "fake-auth-0123" },
    }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

function world(
  overrides: Partial<PushEnvironment> = {},
  existing: ReturnType<typeof fakeSubscription> | null = null,
) {
  let stored = existing;
  const created = fakeSubscription();
  const pushManager = {
    getSubscription: vi.fn(async () => stored),
    subscribe: vi.fn(async () => {
      stored = created;
      return created;
    }),
  };
  const calls: { method: string; path: string; body: unknown }[] = [];
  const answers = new Map<string, Response>();
  const fetchFn = vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return (
      answers.get(path) ??
      new Response(path === PUSH_ROUTES.key.path ? JSON.stringify({ publicKey: PUBLIC_KEY }) : "{}")
    );
  });
  let permission: NotificationPermission = "default";
  const env: PushEnvironment = {
    isSecureContext: true,
    userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/130",
    maxTouchPoints: 5,
    standalone: false,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    permission: () => permission,
    requestPermission: vi.fn(async () => {
      permission = "granted";
      return permission;
    }),
    registration: async () => ({ pushManager }) as unknown as ServiceWorkerRegistration,
    fetch: fetchFn as unknown as typeof fetch,
    ...overrides,
  };
  return {
    env,
    pushManager,
    calls,
    answers,
    created,
    setPermission: (value: NotificationPermission) => {
      permission = value;
    },
    controller: createPushController(env),
  };
}

describe("push controller", () => {
  it("Given a supported secure browser with no permission yet, Then it is off, and nothing asked the browser", async () => {
    const { controller, env } = world();
    expect(await controller.state()).toBe("off");
    expect(env.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    ["no https", { isSecureContext: false }, "insecure"],
    ["no service worker", { hasServiceWorker: false }, "unsupported"],
    ["no push manager", { hasPushManager: false }, "unsupported"],
    ["no notifications", { hasNotification: false }, "unsupported"],
    [
      "an iPhone in the browser",
      { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari", hasPushManager: false },
      "install-ios",
    ],
    [
      "an iPad that says it is a Mac",
      { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", maxTouchPoints: 5 },
      "install-ios",
    ],
  ] as const)(
    "Given %s, Then the state is %s and enabling does not ask for anything",
    async (_name, overrides, expected) => {
      const { controller, env, calls } = world(overrides);
      expect(await controller.state()).toBe(expected);
      expect(await controller.enable()).toBe(expected);
      expect(env.requestPermission).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    },
  );

  it("Given an iPhone with the panel installed on the home screen, Then it can be enabled", async () => {
    const { controller } = world({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari",
      standalone: true,
    });
    expect(await controller.state()).toBe("off");
  });

  it("Given a Mac that is a Mac (no touch), Then it is not taken for an iPad", async () => {
    const { controller } = world({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130",
      maxTouchPoints: 0,
    });
    expect(await controller.state()).toBe("off");
  });

  it("Given the owner turns it on, Then it asks permission, subscribes with the panel's key and registers the device", async () => {
    const { controller, env, pushManager, calls } = world();

    expect(await controller.enable()).toBe("on");

    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(PUBLIC_KEY),
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${PUSH_ROUTES.key.path}`,
      `POST ${PUSH_ROUTES.subscribe.path}`,
    ]);
    expect(calls[1]?.body).toEqual({
      endpoint: ENDPOINT,
      keys: { p256dh: "BP-fake-p256dh-0123456789", auth: "fake-auth-0123" },
    });
    expect(await controller.state()).toBe("on");
  });

  it("Given the owner refuses the question, Then it stays off, says denied, and nothing is subscribed", async () => {
    const { controller, env, pushManager, calls } = world();
    vi.mocked(env.requestPermission).mockResolvedValueOnce("denied");
    expect(await controller.enable()).toBe("denied");
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("Given the browser already blocks the site, Then the state is denied and it does not ask again", async () => {
    const { controller, env, setPermission } = world();
    setPermission("denied");
    expect(await controller.state()).toBe("denied");
    expect(await controller.enable()).toBe("denied");
    expect(env.requestPermission).not.toHaveBeenCalled();
  });

  it("Given the panel refuses the registration, Then the browser subscription is undone and the state is error", async () => {
    const { controller, answers, created } = world();
    answers.set(PUSH_ROUTES.subscribe.path, new Response("{}", { status: 500 }));
    expect(await controller.enable()).toBe("error");
    expect(created.unsubscribe).toHaveBeenCalled();
  });

  it("Given the browser cannot subscribe with its push service, Then the state says so and nothing reaches the panel", async () => {
    const { controller, pushManager, calls } = world();
    pushManager.subscribe.mockRejectedValueOnce(new DOMException("push service error", "AbortError"));
    expect(await controller.enable()).toBe("push-service");
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("Given a subscription made for another key, Then it is replaced by one for the current key", async () => {
    const stale = fakeSubscription(new Uint8Array([1, 2, 3]));
    const { controller, pushManager } = world({}, stale);
    expect(await controller.enable()).toBe("on");
    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
  });

  it("Given a subscription for the current key, Then it is reused, not made again", async () => {
    const { controller, pushManager, calls, setPermission } = world({}, fakeSubscription());
    setPermission("granted");
    expect(await controller.enable()).toBe("on");
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(calls.at(-1)?.path).toBe(PUSH_ROUTES.subscribe.path);
  });

  it("Given it is on, When the owner turns it off, Then the panel forgets the device and the browser drops the subscription", async () => {
    const existing = fakeSubscription();
    const { controller, calls, setPermission } = world({}, existing);
    setPermission("granted");
    expect(await controller.state()).toBe("on");

    expect(await controller.disable()).toBe("off");

    expect(calls).toEqual([
      { method: "POST", path: PUSH_ROUTES.unsubscribe.path, body: { endpoint: ENDPOINT } },
    ]);
    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it("Given it is on, When the panel opens again, Then the subscription is registered again; when off, nothing is sent", async () => {
    const on = world({}, fakeSubscription());
    on.setPermission("granted");
    await on.controller.refresh();
    expect(on.calls.map((call) => call.path)).toEqual([PUSH_ROUTES.subscribe.path]);

    const off = world();
    await off.controller.refresh();
    expect(off.calls).toHaveLength(0);
  });

  it("Given the service worker never shows up, Then enabling ends in error instead of waiting forever", async () => {
    const { controller } = world({ registration: async () => null });
    expect(await controller.enable()).toBe("error");
  });
});

describe("keyBytes", () => {
  it("Given a base64url key, Then it is the 65 bytes of an uncompressed P-256 point", () => {
    const bytes = keyBytes(PUBLIC_KEY);
    expect(bytes).toHaveLength(65);
    expect(bytes[0]).toBe(4);
  });
});
