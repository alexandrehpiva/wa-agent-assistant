/**
 * The direct notifications of the assistant, end to end on the panel's side: the agent token stores one (no message
 * behind it or pointing at one that exists), the owner reads the list, the change notice and the push follow, and the
 * rate limit and the dedupe keep the assistant from flooding the bell. Real HTTP server over the test MongoDB, a fake
 * assistant for the message check and a fake push transport.
 */
import {
  NOTIFICATION_ROUTES,
  NOTIFY_LIMITS,
  PanelErrorCode,
  PUSH_ROUTES,
  pushOpenUrl,
} from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";
import { waitFor } from "../helpers/chat-wait.js";
import { fakeSubscription } from "../helpers/push-fakes.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

const START = 1_700_000_000_000;

let database: TestDatabase;
let fake: FakeChatAssistant;
let server: TestServer;
const clock = { now: START };

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  clock.now = START;
  fake = await FakeChatAssistant.start({ pingMs: 60_000 });
  server = await buildTestServer(database, {
    chatSocketPath: fake.socketPath,
    notifyNow: () => clock.now,
    pushNow: () => clock.now + 1000,
  });
});

afterEach(async () => {
  await server.chatRelay.close();
  await server.app.close();
  await fake.close();
});

const notify = (payload: unknown) =>
  server.asAgent({ method: "POST", url: NOTIFICATION_ROUTES.create.path, payload: payload as object });
const listed = async () =>
  (
    (await server.asOwner({ method: "GET", url: NOTIFICATION_ROUTES.list.path })).json() as {
      notifications: { id: string; title?: string; text: string; messageId: string | null; at: number }[];
    }
  ).notifications;
const openRequest = (payload: unknown) =>
  server.asAgent({ method: "POST", url: NOTIFICATION_ROUTES.requestOpen.path, payload: payload as object });
const settleRequest = (payload: unknown) =>
  server.asAgent({ method: "POST", url: NOTIFICATION_ROUTES.requestSettle.path, payload: payload as object });
const asked = { key: "approval:a1", kind: "approval", text: "Send the summary", expiresAt: START + 600_000 };
const noticesOnTheBus = () => server.changes.filter((change) => change.type === "notification");

async function aMessageId(): Promise<string> {
  const sent = await server.asOwner({
    method: "POST",
    url: "/api/chat/messages",
    payload: { clientId: "notify-m", text: "Which quote is cheaper?" },
  });
  return (sent.json() as { message: { id: string } }).message.id;
}

describe("a direct notification with no message", () => {
  it("Given only a text, When the assistant notifies, Then it is stored, listed to the owner and announced on the bus", async () => {
    const response = await notify({ text: "The contract expires today" });

    expect(response.statusCode).toBe(200);
    const receipt = response.json() as { notification: { id: string; at: number }; duplicate: boolean };
    expect(receipt).toEqual({ notification: { id: expect.any(String), at: START }, duplicate: false });
    expect(await listed()).toEqual([
      { id: receipt.notification.id, text: "The contract expires today", messageId: null, at: START },
    ]);
    expect(noticesOnTheBus()).toEqual([{ type: "notification", notificationId: receipt.notification.id }]);
  });

  it("Given a title, When listed, Then the title is kept and the digest used for repeats never leaves", async () => {
    await notify({ title: "Deadline", text: "Reply today" });

    const response = await server.asOwner({ method: "GET", url: NOTIFICATION_ROUTES.list.path });

    expect(response.json().notifications[0]).toEqual({
      id: expect.any(String),
      title: "Deadline",
      text: "Reply today",
      messageId: null,
      at: START,
    });
    expect(response.body).not.toContain("digest");
  });

  it("Given several notifications, When listed, Then the newest comes first", async () => {
    await notify({ text: "first" });
    clock.now += 1000;
    await notify({ text: "second" });

    expect((await listed()).map((item) => item.text)).toEqual(["second", "first"]);
  });
});

describe("the detail of a direct notification", () => {
  it("Given a detail written by the assistant, When it notifies and the owner lists, Then the detail is stored and returned as written", async () => {
    const detail =
      'O que é: a renovação.\nQuem pediu: a sessão Projeto Alfa.\nTexto exato: "Bom dia, equipe".';

    const response = await notify({ title: "Renovação", text: "Confirme a renovação", detail });

    expect(response.statusCode).toBe(200);
    expect((await listed())[0]).toMatchObject({ title: "Renovação", text: "Confirme a renovação", detail });
  });

  it("Given no detail, When listed, Then the notification has no detail field", async () => {
    await notify({ text: "Sem contexto" });

    expect(Object.keys((await listed())[0] ?? {})).not.toContain("detail");
  });

  it("Given the same title and text with a different detail, When repeated inside the window, Then it is a new notification, not a repeat", async () => {
    await notify({ text: "Confirme", detail: "primeira versão" });
    clock.now += 1000;

    const second = await notify({ text: "Confirme", detail: "segunda versão" });

    expect(second.json().duplicate).toBe(false);
    expect(await listed()).toHaveLength(2);
  });

  it("Given a detail past the limit or empty, Then it is refused as invalid input", async () => {
    for (const detail of ["x".repeat(NOTIFY_LIMITS.detail + 1), "   "]) {
      const response = await notify({ text: "ok", detail });
      expect(response.statusCode).toBe(400);
    }
    expect(await listed()).toEqual([]);
  });
});

describe("a direct notification tied to a message", () => {
  it("Given a message of the chat, When the assistant points at it, Then the notification carries its id", async () => {
    const messageId = await aMessageId();

    const response = await notify({ text: "Look at this one", messageId });

    expect(response.statusCode).toBe(200);
    expect((await listed())[0]).toMatchObject({ text: "Look at this one", messageId });
  });

  it("Given a message that does not exist, When the assistant points at it, Then it is refused as not found and nothing is stored or announced", async () => {
    const response = await notify({ text: "Look", messageId: "ghost" });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe(PanelErrorCode.NotFound);
    expect(await listed()).toEqual([]);
    expect(noticesOnTheBus()).toEqual([]);
  });
});

describe("what keeps the assistant from flooding the bell", () => {
  it("Given the same notification twice, When repeated inside the dedupe window, Then it answers duplicate with the same id and announces nothing new", async () => {
    const first = (await notify({ title: "T", text: "same" })).json();
    clock.now += 60_000;
    const second = await notify({ title: "T", text: "same" });

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ notification: first.notification, duplicate: true });
    expect(await listed()).toHaveLength(1);
    expect(noticesOnTheBus()).toHaveLength(1);
  });

  it("Given the same text after the dedupe window, When sent again, Then it is a new notification", async () => {
    await notify({ text: "same" });
    clock.now += NOTIFY_LIMITS.dedupeSec * 1000 + 1;

    const again = await notify({ text: "same" });

    expect(again.json().duplicate).toBe(false);
    expect(await listed()).toHaveLength(2);
  });

  it("Given the limit per window was used, When one more arrives, Then it is refused with the wait and the limit, and it goes through once the window passes", async () => {
    for (let index = 0; index < NOTIFY_LIMITS.perWindow; index += 1) {
      clock.now += 1000;
      expect((await notify({ text: `news ${index}` })).statusCode).toBe(200);
    }
    clock.now += 1000;

    const refused = await notify({ text: "one too many" });

    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatchObject({
      code: PanelErrorCode.RateLimited,
      details: { limit: NOTIFY_LIMITS.perWindow, windowSec: NOTIFY_LIMITS.windowSec, retryAfterSec: 57 },
    });
    expect(await listed()).toHaveLength(NOTIFY_LIMITS.perWindow);

    clock.now += NOTIFY_LIMITS.windowSec * 1000;
    expect((await notify({ text: "one too many" })).statusCode).toBe(200);
  });

  it("Given a burst that arrives together, When all are sent at once, Then no more than the limit are stored", async () => {
    const results = await Promise.all(
      Array.from({ length: NOTIFY_LIMITS.perWindow + 3 }, (_unused, index) =>
        notify({ text: `burst ${index}` }),
      ),
    );

    expect(results.filter((result) => result.statusCode === 200)).toHaveLength(NOTIFY_LIMITS.perWindow);
    expect(await listed()).toHaveLength(NOTIFY_LIMITS.perWindow);
  });
});

describe("who may call and what is accepted", () => {
  it("Given the owner's cookie or no credential on the agent route, and the agent token on the list, Then each is refused", async () => {
    const owner = await server.asOwner({
      method: "POST",
      url: NOTIFICATION_ROUTES.create.path,
      payload: { text: "x" },
    });
    const anonymous = await server.anonymous({ method: "GET", url: NOTIFICATION_ROUTES.list.path });
    const agent = await server.asAgent({ method: "GET", url: NOTIFICATION_ROUTES.list.path });

    expect(owner.statusCode).toBe(403);
    expect(anonymous.statusCode).toBe(401);
    expect(agent.statusCode).toBe(403);
  });

  it("Given an empty text, a text past the limit or a field the contract does not know, Then it is refused as invalid input", async () => {
    for (const payload of [
      { text: "   " },
      { text: "x".repeat(NOTIFY_LIMITS.text + 1) },
      { text: "ok", title: "x".repeat(NOTIFY_LIMITS.title + 1) },
      { text: "ok", extra: true },
    ]) {
      const response = await notify(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe(PanelErrorCode.InvalidInput);
    }
    expect(await listed()).toEqual([]);
  });
});

describe("the push of a direct notification", () => {
  const subscribe = () =>
    server.asOwner({ method: "POST", url: PUSH_ROUTES.subscribe.path, payload: fakeSubscription("a") });

  it("Given a subscribed device and nobody looking, When the assistant notifies, Then the push carries the id of the notification and opens the chat", async () => {
    await subscribe();

    const { notification } = (await notify({ text: "Needs you" })).json();

    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.payload).toMatchObject({
      id: `notify:${notification.id}`,
      title: "O assistente pede sua atenção",
      body: "Needs you",
      url: pushOpenUrl(
        { kind: "notification", notificationId: `notify:${notification.id}` },
        `notify:${notification.id}`,
      ),
    });
  });

  it("Given a message and a title, Then the push carries that title and opens the notification page, where the message is one tap away", async () => {
    await subscribe();
    const messageId = await aMessageId();

    const { notification } = (await notify({ title: "Deadline", text: "Reply today", messageId })).json();

    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.payload).toMatchObject({
      title: "Deadline",
      url: pushOpenUrl(
        { kind: "notification", notificationId: `notify:${notification.id}` },
        `notify:${notification.id}`,
      ),
    });
    expect((await listed())[0]).toMatchObject({ messageId });
  });

  it("Given a panel in front of the owner, When the assistant notifies, Then the notification is stored and listed but not pushed", async () => {
    await subscribe();
    await server.asOwner({
      method: "POST",
      url: PUSH_ROUTES.presence.path,
      payload: { clientId: "tab-1", visible: true },
    });

    await notify({ text: "Seen on screen" });
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(server.pushTransport.sent).toHaveLength(0);
    expect(await listed()).toHaveLength(1);
  });

  it("Given a repeat that the dedupe swallowed, Then the push does not go out twice", async () => {
    await subscribe();

    await notify({ text: "once" });
    await notify({ text: "once" });
    await waitFor(() => server.pushTransport.sent.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(server.pushTransport.sent).toHaveLength(1);
  });
});

describe("an urgent request of the daemon", () => {
  const subscribe = () =>
    server.asOwner({ method: "POST", url: PUSH_ROUTES.subscribe.path, payload: fakeSubscription("a") });
  const listedRequests = async () =>
    (
      (await server.asOwner({ method: "GET", url: NOTIFICATION_ROUTES.list.path })).json() as {
        notifications: { id: string; request?: { state: string; kind: string; expiresAt: number } }[];
      }
    ).notifications;

  it("Given a request, When the daemon opens it, Then the owner lists it as open with its deadline and an urgent push goes out", async () => {
    await subscribe();

    const response = await openRequest(asked);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ notification: { id: "req:approval:a1", at: START }, duplicate: false });
    expect(await listedRequests()).toEqual([
      expect.objectContaining({
        id: "req:approval:a1",
        request: expect.objectContaining({ state: "open", kind: "approval", expiresAt: START + 600_000 }),
      }),
    ]);
    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.options.urgency).toBe("high");
    expect(server.pushTransport.sent[0]?.payload).toMatchObject({ id: "req:approval:a1", urgent: true });
  });

  it("Given the same key twice, When opened again, Then it is the same request and nothing new goes out", async () => {
    await subscribe();
    await openRequest(asked);
    const again = await openRequest(asked);

    expect(again.json().duplicate).toBe(true);
    await waitFor(() => server.pushTransport.sent.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(server.pushTransport.sent).toHaveLength(1);
    expect(await listedRequests()).toHaveLength(1);
  });

  it("Given an open request, When the daemon says it was answered, Then the entry stops being open and a quiet push replaces the urgent one", async () => {
    await subscribe();
    await openRequest(asked);
    await waitFor(() => server.pushTransport.sent.length === 1);

    const settled = await settleRequest({ key: "approval:a1", state: "answered" });

    expect(settled.json()).toEqual({ ok: true, found: true });
    expect((await listedRequests())[0]?.request?.state).toBe("answered");
    await waitFor(() => server.pushTransport.sent.length === 2);
    expect(server.pushTransport.sent[1]?.payload).toMatchObject({ id: "req:approval:a1", settled: true });
  });

  it("Given a request already ended or one that never existed, When settled, Then it answers found false and changes nothing", async () => {
    await openRequest(asked);
    await settleRequest({ key: "approval:a1", state: "cancelled" });

    expect((await settleRequest({ key: "approval:a1", state: "answered" })).json().found).toBe(false);
    expect((await settleRequest({ key: "ghost", state: "answered" })).json().found).toBe(false);
    expect((await listedRequests())[0]?.request?.state).toBe("cancelled");
  });

  it("Given a deadline that passes with no word from the daemon, Then the panel ends the request as expired by itself", async () => {
    await openRequest({ ...asked, expiresAt: START + 50 });

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await listedRequests())[0]?.request?.state).toBe("expired");
  });

  it("Given urgent requests, When the assistant notifies, Then they do not count against its limit of three a minute", async () => {
    for (const key of ["a", "b", "c", "d"]) await openRequest({ ...asked, key });

    for (const text of ["one", "two", "three"]) {
      expect((await notify({ text })).statusCode).toBe(200);
    }
  });

  it("Given a body the contract does not allow, or the owner's cookie instead of the agent token, Then it is refused", async () => {
    expect((await openRequest({ ...asked, kind: "other" })).statusCode).toBe(400);
    expect((await openRequest({ ...asked, extra: 1 })).statusCode).toBe(400);
    const owner = await server.asOwner({
      method: "POST",
      url: NOTIFICATION_ROUTES.requestOpen.path,
      payload: asked,
    });
    expect(owner.statusCode).toBeGreaterThanOrEqual(401);
  });
});
