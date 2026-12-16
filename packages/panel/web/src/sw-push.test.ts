/** The push half of `public/sw.js`, run against a stand-in for the worker scope (the file is plain JavaScript). */
import { pushOpenUrl } from "@wa-agent/contracts";
import { describe, expect, it, vi } from "vitest";
import SOURCE from "../public/sw.js?raw";

type Handler = (event: Record<string, unknown>) => void;

interface FakeClient {
  url: string;
  visibilityState: "visible" | "hidden";
  focused: boolean;
  postMessage: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

function worker(clients: FakeClient[] = []) {
  const handlers = new Map<string, Handler>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const closed: string[] = [];
  const scope = {
    location: { origin: "https://panel.example" },
    addEventListener: (name: string, handler: Handler) => handlers.set(name, handler),
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn(async () => clients),
      openWindow: vi.fn(async (url: string) => {
        opened.push(url);
      }),
    },
    registration: {
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => {
        shown.push({ title, options });
      }),
      getNotifications: vi.fn(async ({ tag }: { tag: string }) => [{ tag, close: () => closed.push(tag) }]),
    },
  };
  new Function("self", "caches", SOURCE)(scope, { keys: async () => [], delete: async () => true });

  const dispatch = async (name: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    handlers.get(name)?.({ ...event, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    await Promise.all(waits);
  };
  const push = (payload: unknown) =>
    dispatch("push", {
      data: { json: () => (payload instanceof Error ? Promise.reject(payload) : payload) },
    });
  return { shown, opened, closed, scope, dispatch, push };
}

const PAYLOAD = {
  v: 1,
  id: "msg:m-1",
  kind: "message",
  title: "Nova mensagem do assistente",
  body: "Pronto.",
  url: pushOpenUrl({ kind: "notification", notificationId: "msg:m-1" }, "msg:m-1"),
};

const client = (overrides: Partial<FakeClient> = {}): FakeClient => ({
  url: "https://panel.example/#/",
  visibilityState: "hidden",
  focused: false,
  postMessage: vi.fn(),
  focus: vi.fn(async () => undefined),
  ...overrides,
});

describe("service worker, push", () => {
  it("Given a push and no panel window in front, Then a notification is shown with the title, the body and a tag", async () => {
    const { push, shown } = worker([client()]);
    await push(PAYLOAD);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe("Nova mensagem do assistente");
    expect(shown[0]?.options).toMatchObject({ body: "Pronto.", tag: "msg:m-1", data: { url: PAYLOAD.url } });
  });

  it("Given a panel window in front, Then the push stays quiet", async () => {
    const { push, shown } = worker([client({ visibilityState: "visible", focused: true })]);
    await push(PAYLOAD);
    expect(shown).toHaveLength(0);
  });

  it("Given a visible window that is not focused, Then the notification is still shown", async () => {
    const { push, shown } = worker([client({ visibilityState: "visible", focused: false })]);
    await push(PAYLOAD);
    expect(shown).toHaveLength(1);
  });

  it.each([
    ["a payload of another version", { ...PAYLOAD, v: 2 }],
    ["no title", { ...PAYLOAD, title: undefined }],
    ["an address on another site", { ...PAYLOAD, url: "https://evil.example/" }],
    ["a protocol-relative address", { ...PAYLOAD, url: "//evil.example/" }],
    ["a script address", { ...PAYLOAD, url: "javascript:alert(1)" }],
    ["nothing", null],
  ])("Given %s, Then nothing is shown", async (_name, payload) => {
    const { push, shown } = worker();
    await push(payload);
    expect(shown).toHaveLength(0);
  });

  it("Given a payload that is not JSON, Then it is ignored without an error", async () => {
    const { shown, dispatch } = worker();
    await dispatch("push", {
      data: {
        json: () => {
          throw new Error("bad");
        },
      },
    });
    expect(shown).toHaveLength(0);
  });
});

describe("service worker, urgent requests", () => {
  const URGENT = {
    ...PAYLOAD,
    id: "req:approval:a1",
    kind: "request",
    title: "URGENTE: aprove ou negue uma ação",
    body: "Enviar o resumo",
    urgent: true,
    expiresAt: Date.UTC(2026, 11, 16, 15, 35),
  };

  it("Given an urgent push, Then it stays until touched, sounds again on a repeat, vibrates long and says the deadline", async () => {
    const { push, shown } = worker([client()]);
    await push(URGENT);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.options).toMatchObject({
      tag: "req:approval:a1",
      requireInteraction: true,
      renotify: true,
      silent: false,
    });
    const pattern = (shown[0]?.options.vibrate ?? []) as number[];
    expect(pattern.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(2000);
    expect(String(shown[0]?.options.body)).toMatch(/^Enviar o resumo\nResponda até \d{2}:\d{2}\.$/);
  });

  it("Given an ordinary push, Then it has none of the urgent alerts", async () => {
    const { push, shown } = worker([client()]);
    await push(PAYLOAD);
    expect(shown[0]?.options).not.toHaveProperty("requireInteraction");
    expect(shown[0]?.options).not.toHaveProperty("vibrate");
    expect(shown[0]?.options).not.toHaveProperty("renotify");
  });

  it("Given an urgent push and a panel window out of sight, Then that window is asked to play the alarm", async () => {
    const hidden = client();
    const { push } = worker([hidden]);
    await push(URGENT);
    expect(hidden.postMessage).toHaveBeenCalledWith({ type: "wa-panel-urgent-sound" });
  });

  it("Given an ordinary push, Then no window is asked for the alarm", async () => {
    const hidden = client();
    const { push } = worker([hidden]);
    await push(PAYLOAD);
    expect(hidden.postMessage).not.toHaveBeenCalled();
  });

  it("Given an urgent push and a panel window in front, Then nothing is shown and no alarm is asked for", async () => {
    const front = client({ visibilityState: "visible", focused: true });
    const { push, shown } = worker([front]);
    await push(URGENT);
    expect(shown).toHaveLength(0);
    expect(front.postMessage).not.toHaveBeenCalled();
  });

  it("Given the request ended, Then a quiet notification with the same tag replaces the urgent one and closes itself", async () => {
    vi.useFakeTimers();
    try {
      const { push, shown, closed } = worker([client()]);
      const done = push({
        ...URGENT,
        title: "Pedido encerrado",
        body: "Não precisa mais responder.",
        settled: true,
        urgent: undefined,
      });
      await vi.advanceTimersByTimeAsync(4500);
      await done;
      expect(shown).toHaveLength(1);
      expect(shown[0]?.options).toMatchObject({
        tag: "req:approval:a1",
        silent: true,
        requireInteraction: false,
      });
      expect(closed).toEqual(["req:approval:a1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("service worker, tap on a notification", () => {
  const tap = (url: unknown) => ({ notification: { close: vi.fn(), data: { url } } });

  it("Given the panel is open, Then it is focused and told where to go, and no second window opens", async () => {
    const open = client();
    const { dispatch, opened } = worker([open]);
    const event = tap(PAYLOAD.url);

    await dispatch("notificationclick", event);

    expect(event.notification.close).toHaveBeenCalled();
    expect(open.postMessage).toHaveBeenCalledWith({ type: "wa-panel-push-open", url: PAYLOAD.url });
    expect(open.focus).toHaveBeenCalled();
    expect(opened).toHaveLength(0);
  });

  it("Given the panel is closed, Then a window opens at the address of the push", async () => {
    const { dispatch, opened } = worker([]);
    await dispatch("notificationclick", tap(PAYLOAD.url));
    expect(opened).toEqual([PAYLOAD.url]);
  });

  it("Given a window of another origin, Then it is not used", async () => {
    const stranger = client({ url: "https://other.example/" });
    const { dispatch, opened } = worker([stranger]);
    await dispatch("notificationclick", tap(PAYLOAD.url));
    expect(stranger.postMessage).not.toHaveBeenCalled();
    expect(opened).toEqual([PAYLOAD.url]);
  });

  it("Given a notification with no address, Then the panel's home opens", async () => {
    const { dispatch, opened } = worker([]);
    await dispatch("notificationclick", tap(undefined));
    expect(opened).toEqual(["/"]);
  });
});

describe("service worker, what it did before", () => {
  it("Given the script, Then it still stores nothing and answers no fetch itself", () => {
    const code = SOURCE.replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/caches\.open|cache\.put|respondWith/);
    const { scope } = worker();
    expect(scope.clients.matchAll).not.toHaveBeenCalled();
  });

  it("Given an install and an activation, Then it takes over at once and clears old caches as before", async () => {
    const { dispatch, scope } = worker();
    await dispatch("install", {});
    await dispatch("activate", {});
    expect(scope.skipWaiting).toHaveBeenCalled();
    expect(scope.clients.claim).toHaveBeenCalled();
  });
});
