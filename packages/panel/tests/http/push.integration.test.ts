/**
 * Web Push end to end on the panel's side: the real HTTP server over the test MongoDB, the real chat relay following a
 * fake assistant that is a server on a unix socket, and a fake push transport (no network). Covers the owner-only
 * routes, the validation of what a browser sends, the relay following the assistant with every browser closed, and the
 * three outcomes that matter: pushed when nobody looks, held back when a panel is in front, a dead device removed.
 */
import { PUSH_LIMITS, PUSH_ROUTES, pushOpenUrl } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMongoPushStore } from "../../src/store/index.js";
import { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";
import { waitFor } from "../helpers/chat-wait.js";
import { fakeSubscription } from "../helpers/push-fakes.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let fake: FakeChatAssistant;
let server: TestServer;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  fake = await FakeChatAssistant.start({ pingMs: 60_000 });
  server = await buildTestServer(database, { chatSocketPath: fake.socketPath });
});

afterEach(async () => {
  await server.chatRelay.close();
  await server.app.close();
  await fake.close();
});

const subscribe = (name = "a") =>
  server.asOwner({ method: "POST", url: PUSH_ROUTES.subscribe.path, payload: fakeSubscription(name) });

describe("push routes", () => {
  it("Given the owner, When he asks for the key, Then a public key comes back and the private half never does", async () => {
    const response = await server.asOwner({ method: "GET", url: PUSH_ROUTES.key.path });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ publicKey: expect.stringMatching(/^B/) });
    expect(response.body).not.toContain("private");
  });

  it("Given a valid subscription, Then it is registered once per device", async () => {
    expect((await subscribe("a")).json()).toEqual({ ok: true, devices: 1 });
    expect((await subscribe("a")).json()).toEqual({ ok: true, devices: 1 });
    expect((await subscribe("b")).json()).toEqual({ ok: true, devices: 2 });
    const removed = await server.asOwner({
      method: "POST",
      url: PUSH_ROUTES.unsubscribe.path,
      payload: { endpoint: fakeSubscription("a").endpoint },
    });
    expect(removed.json()).toEqual({ ok: true, removed: true });
    expect(server.push.hasSubscribers()).toBe(true);
  });

  it("Given no credential, the assistant's token, or a write with no Origin, Then every route refuses", async () => {
    const routes = [PUSH_ROUTES.key, PUSH_ROUTES.subscribe, PUSH_ROUTES.unsubscribe, PUSH_ROUTES.presence];
    for (const route of routes) {
      const payload = route.method === "POST" ? fakeSubscription() : undefined;
      const anonymous = await server.anonymous({ method: route.method, url: route.path, payload });
      expect(anonymous.statusCode, route.path).toBe(401);
      const agent = await server.asAgent({ method: route.method, url: route.path, payload });
      expect(agent.statusCode, route.path).toBe(403);
    }
    const noOrigin = await server.app.inject({
      method: "POST",
      url: PUSH_ROUTES.subscribe.path,
      headers: { host: `127.0.0.1:${server.port}`, cookie: server.ownerCookie },
      payload: fakeSubscription(),
    });
    expect(noOrigin.statusCode).toBe(403);
    expect(server.pushStore.rows.size).toBe(0);
  });

  it("Given a bad subscription, Then it is refused with a 400 and nothing is stored or echoed", async () => {
    const good = fakeSubscription();
    const bad = [
      { ...good, endpoint: "http://push.example.com/x" },
      { ...good, endpoint: "https://127.0.0.1/x" },
      { ...good, endpoint: "https://localhost/x" },
      { ...good, endpoint: "https://user:pw@push.example.com/x" },
      { ...good, endpoint: "https://push.example.com:8443/x" },
      { ...good, endpoint: `https://push.example.com/${"x".repeat(PUSH_LIMITS.endpointMaxChars)}` },
      { ...good, keys: { ...good.keys, auth: "short" } },
      { ...good, keys: { ...good.keys, p256dh: "not base64 !!!!!!!!!!!!" } },
      { ...good, extra: true },
      { endpoint: good.endpoint },
      {},
    ];
    for (const payload of bad) {
      const response = await server.asOwner({ method: "POST", url: PUSH_ROUTES.subscribe.path, payload });
      expect(response.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
      expect(response.body).not.toContain("push.example.com");
    }
    expect(server.pushStore.rows.size).toBe(0);
  });

  it("Given a bad presence report, Then it is refused", async () => {
    for (const payload of [
      { visible: true },
      { clientId: "a b", visible: true },
      { clientId: "x", visible: "yes" },
    ]) {
      const response = await server.asOwner({ method: "POST", url: PUSH_ROUTES.presence.path, payload });
      expect(response.statusCode).toBe(400);
    }
  });
});

describe("push end to end", () => {
  it("Given a device subscribed and no browser open, When the assistant answers, Then the relay follows it and a push goes out", async () => {
    await subscribe();
    // The relay follows the assistant because a device is subscribed, though no browser is attached.
    await waitFor(() => fake.openStreams === 1);

    fake.say("Texto completo, que fica no chat.", {
      attention: { reason: "Pronto, o arquivo está na pasta." },
    });

    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.payload).toMatchObject({
      kind: "message",
      title: "O assistente pede sua atenção",
      body: "Pronto, o arquivo está na pasta.",
      url: pushOpenUrl({ kind: "notification", notificationId: "msg:msg-1" }, "msg:msg-1"),
    });
  });

  it("Given a device subscribed, When the assistant answers without marking attention, Then nothing is pushed, and a marked one right after is", async () => {
    await subscribe();
    await waitFor(() => fake.openStreams === 1);

    fake.say("Uma resposta comum, só para o chat.");
    fake.say("Texto.", { attention: { reason: "Só você decide isto." } });

    await waitFor(() => server.pushTransport.sent.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.pushTransport.sent).toHaveLength(1);
    expect(server.pushTransport.sent[0]?.payload.body).toBe("Só você decide isto.");
  });

  it("Given a panel in front, When the assistant answers, Then nothing is pushed", async () => {
    await subscribe();
    await waitFor(() => fake.openStreams === 1);
    const report = await server.asOwner({
      method: "POST",
      url: PUSH_ROUTES.presence.path,
      payload: { clientId: "tab-1", visible: true },
    });
    expect(report.statusCode).toBe(200);

    fake.say("Texto.", { attention: { reason: "Está na tela do dono." } });
    // Not pushed, though the relay did see it: the next one, with the panel gone, is.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(server.pushTransport.sent).toHaveLength(0);
    await server.asOwner({
      method: "POST",
      url: PUSH_ROUTES.presence.path,
      payload: { clientId: "tab-1", visible: false },
    });
    fake.say("Texto.", { attention: { reason: "Agora o painel saiu da frente." } });
    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.payload.body).toBe("Agora o painel saiu da frente.");
  });

  it("Given a device the push service dropped, When something arrives, Then it is removed and the chat is untouched", async () => {
    await subscribe("alive");
    await subscribe("dead");
    server.pushTransport.failing.set(fakeSubscription("dead").endpoint, 410);
    await waitFor(() => fake.openStreams === 1);

    fake.say("Texto.", { attention: { reason: "Aviso para os dois." } });

    await waitFor(() => server.pushTransport.sent.length === 1 && server.pushStore.rows.size === 1);
    expect([...server.pushStore.rows.values()].map((row) => row.endpoint)).toEqual([
      fakeSubscription("alive").endpoint,
    ]);
  });

  it("Given a new open pending item, When the panel records it, Then a push opens its page in the panel", async () => {
    await subscribe();
    const at = 1_700_000_000_000 + 59_000;
    const event = await server.repos.events.insert({
      subjectId: null,
      kind: "note",
      at,
      summary: "resumo",
      sessions: [],
      pending: {
        title: "Revisar o orçamento",
        status: "open",
        openedAt: at,
        doneAt: null,
        doneBy: null,
        attention: { reason: "Prazo hoje" },
      },
      source: { type: "agent" },
      viewId: null,
      createdBy: "classifier",
    });

    server.bus.publish({ type: "event", eventId: event.id, subjectId: null });

    await waitFor(() => server.pushTransport.sent.length === 1);
    expect(server.pushTransport.sent[0]?.payload).toMatchObject({
      id: `pending:${event.id}`,
      kind: "pending",
      body: "Prazo hoje: Revisar o orçamento",
      url: pushOpenUrl(
        { kind: "notification", notificationId: `pending:${event.id}` },
        `pending:${event.id}`,
      ),
    });
  });
});

describe("push subscription store (MongoDB)", () => {
  it("Given the real store, Then it keeps one document per endpoint, holds the limit and removes by endpoint", async () => {
    const store = await createMongoPushStore(database.db);
    for (const collection of await database.db.collections()) await collection.deleteMany({});
    for (let index = 0; index < PUSH_LIMITS.maxSubscriptions + 3; index += 1) {
      await store.upsert(fakeSubscription(`d${index}`), 1000 + index, PUSH_LIMITS.maxSubscriptions);
    }
    expect(await store.upsert(fakeSubscription("d12"), 2000, PUSH_LIMITS.maxSubscriptions)).toBe(
      PUSH_LIMITS.maxSubscriptions,
    );
    const rows = await store.list();
    expect(rows).toHaveLength(PUSH_LIMITS.maxSubscriptions);
    expect(rows[0]?.endpoint).toBe(fakeSubscription("d12").endpoint);
    expect(rows.every((row) => row.id !== row.endpoint)).toBe(true);
    expect(await store.removeByEndpoint(fakeSubscription("d12").endpoint)).toBe(true);
    expect(await store.removeByEndpoint(fakeSubscription("d12").endpoint)).toBe(false);
    await store.removeById(rows[1]?.id ?? "");
    expect(await store.list()).toHaveLength(PUSH_LIMITS.maxSubscriptions - 2);
  });
});
