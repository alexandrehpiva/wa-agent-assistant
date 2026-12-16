/**
 * Web Push decisions with no network and no browser: who is pushed what, and when it is held back. The transport is a
 * fake that records what it is asked to send; the store lives in memory.
 */
import {
  type ChatEvent,
  ChatEventType,
  type PanelNotification,
  PUSH_LIMITS,
  pushOpenUrl,
} from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import type { PanelEvent } from "../../src/contracts/domain.js";
import { createPushService, PUSH_MAX_AGE_MS } from "../../src/push/service.js";
import {
  FakePushTransport,
  fakeSubscription,
  fakeVapidStore,
  MemoryPushStore,
} from "../helpers/push-fakes.js";

const NOW = 1_800_000_000_000;

/** Every push opens the detail page of its notification, under the id the bell lists it by. */
const openUrl = (id: string): string => pushOpenUrl({ kind: "notification", notificationId: id }, id);

function world(
  options: {
    readEvent?: (id: string) => Promise<PanelEvent | null>;
    readNotification?: (id: string) => Promise<PanelNotification | null>;
  } = {},
) {
  const transport = new FakePushTransport();
  const store = new MemoryPushStore();
  const logs: { fields: Record<string, unknown>; message: string }[] = [];
  const clock = { now: NOW };
  let wakes = 0;
  const push = createPushService({
    store,
    transport,
    vapid: fakeVapidStore,
    readEvent: options.readEvent ?? (async () => null),
    readNotification: options.readNotification ?? (async () => null),
    logger: {
      warn: (fields, message) => logs.push({ fields, message }),
      error: (fields, message) => logs.push({ fields, message }),
    },
    wake: () => {
      wakes += 1;
    },
    now: () => clock.now,
  });
  return { push, transport, store, logs, clock, wakes: () => wakes };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An answer of the assistant. By default it carries the attention mark, with `text` as its reason; `attention: null` is an ordinary answer. */
function assistantMessage(
  text: string,
  overrides: { id?: string; at?: number; role?: string; attention?: { reason: string } | null } = {},
): ChatEvent {
  const id = overrides.id ?? "m-1";
  return {
    type: ChatEventType.AssistantMessage,
    id: 1,
    at: overrides.at ?? NOW,
    conversationId: "web",
    turnId: "t-1",
    message: {
      id,
      seq: 1,
      role: overrides.role ?? "assistant",
      text,
      replyTo: null,
      replyTos: [],
      pinnedAt: null,
      flags: [],
      subjectId: null,
      clientId: null,
      turnId: "t-1",
      cards: [],
      attachments: [],
      pendingRefs: [],
      ...(overrides.attention === null ? {} : { attention: overrides.attention ?? { reason: text } }),
      at: overrides.at ?? NOW,
    },
  } as unknown as ChatEvent;
}

function approval(approvalId = "ap-1"): ChatEvent {
  return {
    type: ChatEventType.ApprovalRequested,
    id: 2,
    at: NOW,
    conversationId: "web",
    approvalId,
    summary: "Enviar o resumo ao cliente",
    destination: null,
    expiresAt: NOW + 600_000,
    messageId: "m-9",
  } as ChatEvent;
}

function pendingEvent(overrides: Partial<PanelEvent> = {}, status: "open" | "done" = "open"): PanelEvent {
  return {
    id: "ev-1",
    subjectId: "sub-1",
    kind: "note",
    at: NOW,
    summary: "resumo",
    sessions: [],
    pending: {
      title: "Revisar o contrato",
      status,
      openedAt: NOW - 1000,
      doneAt: null,
      doneBy: null,
      attention: { reason: "Vence hoje" },
    },
    source: { type: "agent" },
    viewId: null,
    movedFrom: null,
    createdBy: "agent",
    createdAt: NOW,
    ...overrides,
  } as PanelEvent;
}

describe("push service", () => {
  it("Given a subscribed device and nobody looking, When the assistant answers, Then one short push goes out", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription("a"));

    push.onChatEvent(assistantMessage("Pronto, **o relatório** está feito."));
    await settle();

    expect(transport.sent).toHaveLength(1);
    const sent = transport.sent[0];
    expect(sent?.endpoint).toBe(fakeSubscription("a").endpoint);
    expect(sent?.payload).toMatchObject({
      v: 1,
      id: "msg:m-1",
      kind: "message",
      title: "O assistente pede sua atenção",
      body: "Pronto, o relatório está feito.",
      url: openUrl("msg:m-1"),
    });
    expect(sent?.options).toMatchObject({ urgency: "normal", ttlSeconds: 6 * 3600 });
    expect(JSON.stringify(sent?.payload).length).toBeLessThan(1024);
  });

  it("Given an ordinary answer the assistant did not mark, Then no push goes out, whatever the text says", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());

    push.onChatEvent(assistantMessage("URGENTE: erro crítico, decida agora!", { attention: null }));
    await settle();

    expect(transport.sent).toHaveLength(0);
  });

  it("Given a marked file with no text, Then the push says it is a file and gives the reason", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    const event = assistantMessage("", { attention: { reason: "O orçamento revisado está pronto" } });
    (event as unknown as { message: { cards: unknown[] } }).message.cards = [
      { kind: "file", file: { id: "f1", name: "orcamento.pdf" } },
    ];

    push.onChatEvent(event);
    await settle();

    expect(transport.sent[0]?.payload).toMatchObject({
      kind: "file",
      title: "Arquivo que pede sua atenção",
      body: "O orçamento revisado está pronto",
    });
  });

  it("Given a long answer, Then the body is the same one-line excerpt the bell shows", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(assistantMessage(`${"palavra ".repeat(80)}\n\nfim`));
    await settle();
    expect(transport.sent[0]?.payload.body).toHaveLength(141);
    expect(transport.sent[0]?.payload.body.endsWith("…")).toBe(true);
  });

  it("Given a request for a yes, Then it is urgent, lasts until its deadline and opens the chat at the message", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(approval());
    await settle();
    expect(transport.sent[0]?.options).toMatchObject({ urgency: "high", ttlSeconds: 600 });
    expect(transport.sent[0]?.payload).toMatchObject({
      kind: "approval",
      urgent: true,
      expiresAt: NOW + 600_000,
      url: openUrl("approval:ap-1"),
    });
  });

  it("Given a request for a yes that is then decided, Then a quiet push with the same id replaces the urgent one, once", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(approval());
    const resolved = {
      type: ChatEventType.ApprovalResolved,
      id: 4,
      at: NOW + 5000,
      conversationId: "web",
      approvalId: "ap-1",
      decision: "approved",
      via: "whatsapp",
    } as ChatEvent;
    push.onChatEvent(resolved);
    push.onChatEvent(resolved);
    await settle();
    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1]?.payload).toMatchObject({ id: "approval:ap-1", settled: true });
    expect(transport.sent[1]?.payload.urgent).toBeUndefined();
    expect(transport.sent[1]?.options).toMatchObject({ urgency: "normal", ttlSeconds: 120 });
  });

  it("Given a request for a code, Then the push opens the chat with no message and says nothing of the code", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent({
      type: ChatEventType.GateRequested,
      id: 3,
      at: NOW,
      conversationId: "web",
      gateId: "g-1",
      reason: "totp",
      attemptsLeft: 3,
      expiresAt: NOW + 1000,
    } as ChatEvent);
    await settle();
    expect(transport.sent[0]?.payload).toMatchObject({
      kind: "gate",
      body: "Abra o chat para responder.",
      url: openUrl("gate:g-1"),
    });
  });

  it("Given what the owner wrote himself, a delta or a progress event, Then nothing is pushed", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(assistantMessage("oi", { role: "owner" }));
    push.onChatEvent({
      type: ChatEventType.TurnStarted,
      id: 4,
      at: NOW,
      conversationId: "web",
      turnId: "t-1",
    } as ChatEvent);
    await settle();
    expect(transport.sent).toHaveLength(0);
  });

  it("Given a panel window in front, Then no push; once it leaves or lapses, the next one goes", async () => {
    const { push, transport, clock } = world();
    await push.subscribe(fakeSubscription());

    push.reportPresence("tab-1", true);
    push.onChatEvent(assistantMessage("um", { id: "m-1" }));
    await settle();
    expect(transport.sent).toHaveLength(0);

    push.reportPresence("tab-1", false);
    push.onChatEvent(assistantMessage("dois", { id: "m-2" }));
    await settle();
    expect(transport.sent).toHaveLength(1);

    push.reportPresence("tab-2", true);
    clock.now += PUSH_LIMITS.presenceTtlMs + 1;
    push.onChatEvent(assistantMessage("três", { id: "m-3", at: clock.now }));
    await settle();
    expect(transport.sent).toHaveLength(2);
  });

  it("Given a window still reporting, Then it keeps the push silent for as long as it reports", async () => {
    const { push, transport, clock } = world();
    await push.subscribe(fakeSubscription());
    push.reportPresence("tab-1", true);
    clock.now += PUSH_LIMITS.presenceTtlMs - 1000;
    push.reportPresence("tab-1", true);
    clock.now += PUSH_LIMITS.presenceTtlMs - 1000;
    push.onChatEvent(assistantMessage("x", { at: clock.now }));
    await settle();
    expect(transport.sent).toHaveLength(0);
  });

  it("Given the same thing twice, Then it is pushed once (by the id the bell uses)", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(assistantMessage("igual"));
    push.onChatEvent(assistantMessage("igual"));
    await settle();
    expect(transport.sent).toHaveLength(1);
  });

  it("Given something older than the freshness window, Then it is a replay and is not pushed", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(assistantMessage("velha", { at: NOW - PUSH_MAX_AGE_MS - 1 }));
    await settle();
    expect(transport.sent).toHaveLength(0);
  });

  it("Given no device subscribed, Then nothing is sent and the relay is not asked to follow the assistant", async () => {
    const { push, transport, wakes } = world();
    push.onChatEvent(assistantMessage("sem ninguém"));
    await settle();
    expect(transport.sent).toHaveLength(0);
    expect(push.hasSubscribers()).toBe(false);
    expect(wakes()).toBe(0);
  });

  it("Given the first device subscribes, Then the relay is woken once; the last one leaving stops the following", async () => {
    const { push, wakes } = world();
    await push.subscribe(fakeSubscription("a"));
    await push.subscribe(fakeSubscription("b"));
    expect(wakes()).toBe(1);
    expect(push.hasSubscribers()).toBe(true);
    await push.unsubscribe(fakeSubscription("a").endpoint);
    await push.unsubscribe(fakeSubscription("b").endpoint);
    expect(push.hasSubscribers()).toBe(false);
  });

  it("Given a device the push service says is gone (410 or 404), Then it is removed and the others still get the push", async () => {
    const { push, transport, store } = world();
    await push.subscribe(fakeSubscription("alive"));
    await push.subscribe(fakeSubscription("dead"));
    await push.subscribe(fakeSubscription("missing"));
    transport.failing.set(fakeSubscription("dead").endpoint, 410);
    transport.failing.set(fakeSubscription("missing").endpoint, 404);

    push.onChatEvent(assistantMessage("olá"));
    await settle();

    expect(transport.sent.map((sent) => sent.endpoint)).toEqual([fakeSubscription("alive").endpoint]);
    expect([...store.rows.values()].map((row) => row.endpoint)).toEqual([fakeSubscription("alive").endpoint]);
  });

  it("Given a push service that fails otherwise, Then the device stays and the log holds only a status and a digest", async () => {
    const { push, transport, store, logs } = world();
    await push.subscribe(fakeSubscription("flaky"));
    transport.failing.set(fakeSubscription("flaky").endpoint, 503);

    push.onChatEvent(assistantMessage("olá"));
    await settle();

    expect(store.rows.size).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.fields).toMatchObject({ status: 503 });
    const text = JSON.stringify(logs);
    expect(text).not.toContain("push.example.com");
    expect(text).not.toContain(fakeSubscription("flaky").keys.auth);
  });

  it("Given a network failure, Then it is logged with no status and does not throw", async () => {
    const { push, transport, logs } = world();
    await push.subscribe(fakeSubscription());
    transport.failing.set(fakeSubscription().endpoint, null);
    expect(() => push.onChatEvent(assistantMessage("olá"))).not.toThrow();
    await settle();
    expect(logs[0]?.fields).toMatchObject({ status: null });
  });

  it("Given a push service that never answers, Then the chat is not held back", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    let release: () => void = () => undefined;
    transport.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = Date.now();
    push.onChatEvent(assistantMessage("devagar"));
    expect(Date.now() - started).toBeLessThan(50);
    release();
    await settle();
    expect(transport.sent).toHaveLength(1);
  });

  it("Given more devices than the limit, Then the one seen least recently is dropped", async () => {
    const { push, store, clock } = world();
    for (let index = 0; index < PUSH_LIMITS.maxSubscriptions + 2; index += 1) {
      clock.now += 1000;
      await push.subscribe(fakeSubscription(`d${index}`));
    }
    expect(store.rows.size).toBe(PUSH_LIMITS.maxSubscriptions);
    const endpoints = [...store.rows.values()].map((row) => row.endpoint);
    expect(endpoints).not.toContain(fakeSubscription("d0").endpoint);
    expect(endpoints).toContain(fakeSubscription(`d${PUSH_LIMITS.maxSubscriptions + 1}`).endpoint);
  });

  it("Given a subscribed device that subscribes again, Then it is one device, not two", async () => {
    const { push, store } = world();
    await push.subscribe(fakeSubscription("same"));
    expect(await push.subscribe(fakeSubscription("same"))).toBe(1);
    expect(store.rows.size).toBe(1);
  });

  describe("pending items", () => {
    it("Given a new open pending item, When the bus announces the event, Then a push opens its subject page", async () => {
      const { push, transport } = world({ readEvent: async () => pendingEvent() });
      await push.subscribe(fakeSubscription());
      push.onChange({ type: "event", eventId: "ev-1", subjectId: "sub-1" });
      await settle();
      expect(transport.sent[0]?.payload).toMatchObject({
        id: "pending:ev-1",
        kind: "pending",
        title: "Pendência que pede sua atenção",
        body: "Vence hoje: Revisar o contrato",
        url: openUrl("pending:ev-1"),
      });
    });

    it("Given a pending item with no subject, Then it opens its notification page all the same", async () => {
      const { push, transport } = world({ readEvent: async () => pendingEvent({ subjectId: null }) });
      await push.subscribe(fakeSubscription());
      push.onChange({ type: "event", eventId: "ev-1", subjectId: null });
      await settle();
      expect(transport.sent[0]?.payload.url).toBe(openUrl("pending:ev-1"));
    });

    it("Given an open pending item the assistant did not mark, Then nothing is pushed", async () => {
      const unmarked = pendingEvent({
        pending: {
          title: "Anotar a medida",
          status: "open",
          openedAt: NOW - 1000,
          doneAt: null,
          doneBy: null,
        },
      });
      const { push, transport } = world({ readEvent: async () => unmarked });
      await push.subscribe(fakeSubscription());
      push.onChange({ type: "event", eventId: "ev-1", subjectId: "sub-1" });
      await settle();
      expect(transport.sent).toHaveLength(0);
    });

    it("Given a finished item, one the owner's own message made, or an old one, Then nothing is pushed", async () => {
      for (const event of [
        pendingEvent({}, "done"),
        pendingEvent({ source: { type: "panel", outgoingId: "o-1" } }),
        pendingEvent({
          pending: {
            title: "Antiga",
            status: "open",
            openedAt: NOW - PUSH_MAX_AGE_MS - 1,
            doneAt: null,
            doneBy: null,
            attention: { reason: "Velha" },
          },
        }),
        pendingEvent({ pending: null }),
      ]) {
        const { push, transport } = world({ readEvent: async () => event });
        await push.subscribe(fakeSubscription());
        push.onChange({ type: "event", eventId: "ev-1", subjectId: "sub-1" });
        await settle();
        expect(transport.sent).toHaveLength(0);
      }
    });

    it("Given other changes of the bus or a read that fails, Then nothing is pushed and nothing throws", async () => {
      const { push, transport, logs } = world({
        readEvent: async () => {
          throw new Error("database down");
        },
      });
      await push.subscribe(fakeSubscription());
      push.onChange({ type: "subject", subjectId: "s" });
      push.onChange({ type: "ingest" });
      expect(() => push.onChange({ type: "event", eventId: "ev-1", subjectId: null })).not.toThrow();
      await settle();
      expect(transport.sent).toHaveLength(0);
      expect(logs).toHaveLength(1);
    });
  });
});

describe("push service: direct notifications of the assistant", () => {
  const notification = (overrides: Partial<PanelNotification> = {}): PanelNotification => ({
    id: "n-1",
    text: "O contrato vence hoje",
    messageId: null,
    at: NOW,
    ...overrides,
  });
  const noticeOf = (id = "n-1") => ({ type: "notification", notificationId: id }) as const;

  it("Given a notification with no title and no message, When it is stored, Then one push goes out with the default title and opens the chat", async () => {
    const { push, transport } = world({ readNotification: async () => notification() });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf());
    await settle();

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.payload).toMatchObject({
      id: "notify:n-1",
      kind: "message",
      title: "O assistente pede sua atenção",
      body: "O contrato vence hoje",
      url: openUrl("notify:n-1"),
    });
  });

  it("Given a notification with a title and a message, Then the push carries the title and opens its notification page", async () => {
    const { push, transport } = world({
      readNotification: async () => notification({ title: "Prazo", messageId: "m-7" }),
    });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf());
    await settle();

    expect(transport.sent[0]?.payload).toMatchObject({
      title: "Prazo",
      url: openUrl("notify:n-1"),
    });
  });

  it("Given the same notice twice, a panel in front, or one that is gone, Then it is pushed once, never to a screen being looked at and never invented", async () => {
    const { push, transport } = world({
      readNotification: async (id) => (id === "n-1" ? notification() : null),
    });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf());
    push.onChange(noticeOf());
    push.onChange(noticeOf("n-gone"));
    await settle();
    expect(transport.sent).toHaveLength(1);

    push.reportPresence("tab-1", true);
    push.onChange(noticeOf("n-2"));
    await settle();
    expect(transport.sent).toHaveLength(1);
  });

  it("Given a notification older than the freshness window or no device subscribed, Then nothing is pushed", async () => {
    const stale = world({ readNotification: async () => notification({ at: NOW - PUSH_MAX_AGE_MS - 1 }) });
    await stale.push.subscribe(fakeSubscription());
    stale.push.onChange(noticeOf());
    const nobody = world({ readNotification: async () => notification() });
    nobody.push.onChange(noticeOf());
    await settle();

    expect(stale.transport.sent).toHaveLength(0);
    expect(nobody.transport.sent).toHaveLength(0);
  });
});

describe("push service: urgent requests of the daemon", () => {
  const request = (
    overrides: Partial<NonNullable<PanelNotification["request"]>> = {},
  ): PanelNotification => ({
    id: "req:group_send:g1",
    text: "Enviar uma mensagem ao grupo da família",
    messageId: null,
    at: NOW,
    request: {
      key: "group_send:g1",
      kind: "group_send",
      expiresAt: NOW + 15 * 60_000,
      state: "open",
      settledAt: null,
      ...overrides,
    },
  });
  const noticeOf = { type: "notification", notificationId: "req:group_send:g1" } as const;

  it("Given an open request, When it is stored, Then an urgent push goes out with the title of its kind, the deadline and a time to live that ends with it", async () => {
    const { push, transport } = world({ readNotification: async () => request() });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf);
    await settle();

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.options).toMatchObject({ urgency: "high", ttlSeconds: 900 });
    expect(transport.sent[0]?.payload).toMatchObject({
      id: "req:group_send:g1",
      kind: "request",
      title: "URGENTE: confirme o envio em grupo",
      body: "Enviar uma mensagem ao grupo da família",
      urgent: true,
      expiresAt: NOW + 15 * 60_000,
      url: openUrl("req:group_send:g1"),
    });
  });

  it("Given a session question with a day left, When it is stored, Then the push is an ordinary one: no urgent flag, no deadline, normal urgency", async () => {
    const { push, transport } = world({
      readNotification: async () =>
        request({ key: "question:q1", kind: "question", expiresAt: NOW + 24 * 3_600_000 }),
    });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf);
    await settle();

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.options).toMatchObject({ urgency: "normal" });
    expect(transport.sent[0]?.payload).toMatchObject({ title: "Uma sessão espera sua resposta" });
    expect(transport.sent[0]?.payload.urgent).toBeUndefined();
    expect(transport.sent[0]?.payload.expiresAt).toBeUndefined();
  });

  it("Given a session question with 30 minutes left, When it is stored, Then the push is urgent with the deadline", async () => {
    const { push, transport } = world({
      readNotification: async () =>
        request({ key: "question:q2", kind: "question", expiresAt: NOW + 30 * 60_000 }),
    });
    await push.subscribe(fakeSubscription());

    push.onChange(noticeOf);
    await settle();

    expect(transport.sent[0]?.options).toMatchObject({ urgency: "high", ttlSeconds: 1800 });
    expect(transport.sent[0]?.payload).toMatchObject({ urgent: true, expiresAt: NOW + 30 * 60_000 });
  });

  it("Given a request with more than an hour left, Then the push is kept for an hour at most", async () => {
    const { push, transport } = world({
      readNotification: async () => request({ expiresAt: NOW + 12 * 3_600_000 }),
    });
    await push.subscribe(fakeSubscription());
    push.onChange(noticeOf);
    await settle();
    expect(transport.sent[0]?.options.ttlSeconds).toBe(3600);
  });

  it("Given a request that was answered, When it is read again, Then a quiet push with the same id goes out once and the urgent one is not repeated", async () => {
    let current = request();
    const { push, transport, clock } = world({ readNotification: async () => current });
    await push.subscribe(fakeSubscription());
    push.onChange(noticeOf);
    await settle();

    clock.now += 60_000;
    current = request({ state: "answered", settledAt: clock.now });
    push.onChange(noticeOf);
    push.onChange(noticeOf);
    await settle();

    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1]?.payload).toMatchObject({ id: "req:group_send:g1", settled: true });
    expect(transport.sent[1]?.payload.urgent).toBeUndefined();
    expect(transport.sent[1]?.options).toMatchObject({ urgency: "normal" });
  });

  it("Given a panel window in front, Then an urgent request is not pushed to the screen being looked at", async () => {
    const { push, transport } = world({ readNotification: async () => request() });
    await push.subscribe(fakeSubscription());
    push.reportPresence("tab-1", true);
    push.onChange(noticeOf);
    await settle();
    expect(transport.sent).toHaveLength(0);
  });

  it("Given an ordinary answer of the assistant, Then its push is not urgent", async () => {
    const { push, transport } = world();
    await push.subscribe(fakeSubscription());
    push.onChatEvent(assistantMessage("pronto"));
    await settle();
    expect(transport.sent[0]?.payload.urgent).toBeUndefined();
    expect(transport.sent[0]?.options.urgency).toBe("normal");
  });
});
