import { fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeEventSource, json, makeEvent } from "../../test/fakes.js";
import {
  act,
  createFakeChat,
  event,
  message,
  openSheet,
  renderChat,
  screen,
  vi,
  waitFor,
} from "../chat/chat-test-kit.js";

/** The oscillators started, by frequency: a chime is two notes. */
const started: number[] = [];
/** The wave of each oscillator started: a chime is a sine, the alarm of an urgent request is a square. */
const waves: string[] = [];

class FakeAudio {
  state = "running";
  currentTime = 0;
  destination = {};
  resume = vi.fn(() => Promise.resolve());
  createGain() {
    return {
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    };
  }
  createOscillator() {
    const note = {
      type: "",
      frequency: {
        value: 0,
        setValueAtTime: (hz: number) => {
          note.frequency.value = hz;
        },
      },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    note.start = vi.fn(() => {
      started.push(note.frequency.value);
      waves.push(note.type);
    });
    return note;
  }
}

const vibrate = vi.fn(() => true);

beforeEach(() => {
  started.length = 0;
  waves.length = 0;
  vibrate.mockClear();
  vi.stubGlobal("AudioContext", FakeAudio);
  Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "vibrate");
});

const answer = (id: number, text: string, extra: Partial<Parameters<typeof message>[0]> = {}) =>
  event(id, {
    type: "assistant.message",
    turnId: `t${id}`,
    message: message({ id: `m${id}`, seq: id, text, ...extra }),
  });

const fileCardOf = (id: string) => ({
  id,
  hash: null,
  name: "orcamento.pdf",
  mime: "application/pdf",
  size: 10,
  kind: "document" as const,
  origin: "assistant" as const,
  available: true,
});

/** An answer the assistant marked, with its own tool, as needing the owner's special attention. */
const flagged = (id: number, reason: string, extra: Partial<Parameters<typeof message>[0]> = {}) =>
  answer(id, "Texto completo da resposta, que fica no chat.", { attention: { reason }, ...extra });

async function ready(chat = createFakeChat({ messages: [] })) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  // The first touch unlocks the sound, as it would for the owner.
  fireEvent.pointerDown(document.body);
  return page;
}

const bell = () => screen.getByRole("button", { name: /^Notificações/ });
const lookingAtThePage = () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
};
const hiddenTab = () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
};

describe("the bell", () => {
  it("Given the chat is closed, When the assistant answers, Then the bell counts it, lists title, description and time, and chimes and vibrates", async () => {
    hiddenTab();
    const page = await ready();
    page.push(flagged(5, "O orçamento do marceneiro chegou."));

    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    expect(started).toEqual([880, 1175]);
    expect(vibrate).toHaveBeenCalledTimes(1);

    await page.user.click(bell());
    const panel = screen.getByRole("dialog", { name: "Lista de notificações" });
    expect(within(panel).getByText("O assistente pede sua atenção")).toBeTruthy();
    expect(within(panel).getByText("O orçamento do marceneiro chegou.")).toBeTruthy();
    expect(panel.querySelector("time")).not.toBeNull();
  });

  it("Given an ordinary answer the assistant did not mark, When it comes on the stream, Then nothing is listed, nothing sounds and the browser is not told", async () => {
    const shown = vi.fn(() => ({ close: vi.fn(), onclick: null }));
    vi.stubGlobal(
      "Notification",
      Object.assign(shown, { permission: "granted", requestPermission: vi.fn() }),
    );
    hiddenTab();
    const page = await ready();
    page.push(answer(5, "O orçamento do marceneiro chegou."));
    page.push(answer(6, "", { cards: [{ kind: "file", file: fileCardOf("f9") }] }));

    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(started).toEqual([]);
    expect(vibrate).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
  });

  it("Given a message the assistant marked next to one it did not, When both arrive, Then only the marked one is listed, with its reason", async () => {
    hiddenTab();
    const page = await ready();
    page.push(answer(5, "Andamento: estou conferindo."));
    page.push(flagged(6, "Só você pode escolher o fornecedor"));

    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    await page.user.click(bell());
    const panel = screen.getByRole("dialog", { name: "Lista de notificações" });
    expect(within(panel).getByText("Só você pode escolher o fornecedor")).toBeTruthy();
    expect(within(panel).queryByText(/Andamento/)).toBeNull();
  });

  it("Given an open pending item the assistant did not mark, When it appears, Then it is not announced", async () => {
    hiddenTab();
    const chat = createFakeChat({ messages: [] });
    let open = [] as ReturnType<typeof makeEvent>[];
    chat.routes["GET /api/events"] = ({ url }) =>
      json({ events: url.searchParams.get("filter") === "pending_open" ? open : [] });
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/events")).toBeGreaterThan(0));

    open = [
      makeEvent({
        id: "e-plain",
        summary: "Anotar a medida",
        pending: {
          title: "Anotar a medida",
          status: "open",
          openedAt: Date.now(),
          doneAt: null,
          doneBy: null,
        },
      }),
    ];
    act(() =>
      FakeEventSource.last().emitChange({ type: "event", eventId: "e-plain", subjectId: "s-kitchen" }),
    );
    await waitFor(() => expect(page.fake.count("GET /api/events")).toBeGreaterThan(1));

    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(started).toEqual([]);
  });

  it("Given a message the owner wrote, When it comes on the stream, Then nothing is listed and nothing sounds", async () => {
    hiddenTab();
    const page = await ready();
    page.push(answer(5, "Comprar o puxador", { role: "owner", clientId: "c1" }));
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(started).toEqual([]);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("Given the same event arrives again (the stream resumed), Then it is listed once and sounds once", async () => {
    hiddenTab();
    const page = await ready();
    page.push(flagged(5, "Primeira vez"));
    page.push(flagged(5, "Primeira vez"));
    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    expect(started).toHaveLength(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("Given the page is reloaded, When the same event comes again, Then it does not sound again", async () => {
    hiddenTab();
    const first = await ready();
    first.push(flagged(5, "Mensagem antiga"));
    started.length = 0;
    vibrate.mockClear();
    document.body.innerHTML = "";
    const second = await ready();
    second.push(flagged(5, "Mensagem antiga"));
    expect(started).toEqual([]);
    expect(vibrate).not.toHaveBeenCalled();
    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
  });

  it("Given the chat is open and the tab is in front, When the assistant answers, Then it is listed as read and makes no sound", async () => {
    lookingAtThePage();
    const page = await ready();
    await openSheet(page);
    page.push(flagged(5, "Você já está vendo isto"));
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(started).toEqual([]);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("Given the tab is in front but the chat is closed, When the assistant answers, Then it sounds", async () => {
    lookingAtThePage();
    const page = await ready();
    page.push(flagged(5, "Chegou aqui"));
    expect(started).toEqual([880, 1175]);
  });

  it("Given the owner has not touched the page yet, When something arrives, Then it is listed and no sound is attempted", async () => {
    hiddenTab();
    const page = renderChat(createFakeChat({ messages: [] }));
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    page.push(flagged(5, "Antes do primeiro toque"));
    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    expect(started).toEqual([]);
  });

  it("Given a file from the assistant without text, Then the notification says it is a file", async () => {
    hiddenTab();
    const page = await ready();
    page.push(
      answer(6, "", {
        attention: { reason: "O orçamento revisado está pronto" },
        attachments: [
          {
            id: "f1",
            hash: null,
            name: "orcamento.pdf",
            mime: "application/pdf",
            size: 10,
            kind: "document",
            origin: "assistant",
            available: true,
          },
        ],
      }),
    );
    await page.user.click(bell());
    expect(screen.getByText("Arquivo que pede sua atenção")).toBeTruthy();
    expect(screen.getByText("O orçamento revisado está pronto")).toBeTruthy();
  });

  it("Given an approval is requested, Then it is listed, and when it is decided elsewhere it is marked read", async () => {
    hiddenTab();
    const page = await ready();
    page.push(
      event(7, {
        type: "approval.requested",
        approvalId: "ap1",
        summary: "Enviar a proposta ao cliente",
        destination: null,
        expiresAt: 1_800_000_000_000,
        messageId: "m7",
      } as never),
    );
    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    page.push(
      event(8, { type: "approval.resolved", approvalId: "ap1", decision: "approved", via: "web" } as never),
    );
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
  });
});

describe("opening a notification", () => {
  it("Given a notification of a message, When it is clicked, Then its detail page opens, it is marked read, and the message is one tap away", async () => {
    hiddenTab();
    const chat = createFakeChat({
      messages: [message({ id: "m5", seq: 5, text: "Resposta do marceneiro" })],
    });
    const page = await ready(chat);
    page.push(flagged(6, "Outra resposta"));
    await page.user.click(bell());
    await page.user.click(
      screen.getByRole("button", { name: /Abrir: O assistente pede sua atenção\. Outra resposta/ }),
    );

    expect(window.location.hash).toBe("#/notificacao/msg%3Am6");
    const detail = await screen.findByRole("article", { name: "O assistente pede sua atenção" });
    expect(within(detail).getByText("Outra resposta")).toBeTruthy();
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(screen.queryByRole("dialog", { name: "Lista de notificações" })).toBeNull();

    await page.user.click(within(detail).getByRole("button", { name: "Ver a mensagem no chat" }));
    await screen.findByText("Pronto");
    await waitFor(() => expect(document.querySelector('[data-message-id="m6"]')).not.toBeNull());
  });

  it("Given a message that is not loaded, When its notification is opened and the message asked for, Then the page around it is fetched", async () => {
    hiddenTab();
    const old = message({ id: "m1", seq: 1, text: "Mensagem lá atrás" });
    const chat = createFakeChat({ messages: [message({ id: "m9", seq: 9, text: "Recente" })] });
    chat.around.m1 = [old];
    const page = await ready(chat);
    page.push(flagged(1, "Mensagem lá atrás"));
    await page.user.click(bell());
    await page.user.click(screen.getByRole("button", { name: /Abrir: O assistente pede sua atenção/ }));
    await page.user.click(await screen.findByRole("button", { name: "Ver a mensagem no chat" }));
    await waitFor(() => expect(document.querySelector('[data-message-id="m1"]')).not.toBeNull());
  });

  it("Given a notification of a pending item, When it is clicked and the pending item asked for, Then the subject page opens and the item is shown and marked read", async () => {
    hiddenTab();
    const chat = createFakeChat({ messages: [] });
    let open = [] as ReturnType<typeof makeEvent>[];
    chat.routes["GET /api/events"] = ({ url }) =>
      json({ events: url.searchParams.get("filter") === "pending_open" ? open : [] });
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/events")).toBeGreaterThan(0));

    open = [
      makeEvent({
        id: "e-new",
        summary: "Cobrar o marceneiro",
        pending: {
          title: "Cobrar o marceneiro",
          status: "open",
          openedAt: Date.now(),
          doneAt: null,
          doneBy: null,
          attention: { reason: "O prazo vence hoje" },
        },
      }),
    ];
    act(() => FakeEventSource.last().emitChange({ type: "event", eventId: "e-new", subjectId: "s-kitchen" }));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));
    expect(started).toEqual([880, 1175]);

    await page.user.click(bell());
    await page.user.click(screen.getByRole("button", { name: /Abrir: Pendência que pede sua atenção/ }));
    expect(window.location.hash).toBe("#/notificacao/pending%3Ae-new");
    await page.user.click(await screen.findByRole("button", { name: "Ver a pendência" }));
    expect(window.location.hash).toBe("#/assunto/s-kitchen");
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    await waitFor(() => expect(document.querySelector('[data-pending-id="e-new"]')).not.toBeNull());
  });

  it("Given pending items that were open when the screen opened, Then they are not announced", async () => {
    hiddenTab();
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/events"] = ({ url }) =>
      json({
        events:
          url.searchParams.get("filter") === "pending_open"
            ? [
                makeEvent({
                  id: "e-old",
                  summary: "Já existia",
                  pending: {
                    title: "Já existia",
                    status: "open",
                    openedAt: 1,
                    doneAt: null,
                    doneBy: null,
                    attention: { reason: "Já existia e importava" },
                  },
                }),
              ]
            : [],
      });
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/events")).toBeGreaterThan(0));
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(started).toEqual([]);
  });
});

describe("the list", () => {
  it("Given unread notifications, When mark all is pressed, Then none is unread and the button is off", async () => {
    hiddenTab();
    const page = await ready();
    page.push(answer(5, "Um"));
    page.push(answer(6, "Dois"));
    await page.user.click(bell());
    await page.user.click(screen.getByRole("button", { name: "Marcar todas como lidas" }));
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
    expect(
      (screen.getByRole("button", { name: "Marcar todas como lidas" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("Given the list is open, When Esc is pressed, Then it closes and the focus returns to the bell", async () => {
    const page = await ready();
    await page.user.click(bell());
    expect(screen.getByRole("dialog", { name: "Lista de notificações" })).toBeTruthy();
    await page.user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Lista de notificações" })).toBeNull();
    expect(document.activeElement).toBe(bell());
  });

  it("Given nothing arrived, Then the list says so", async () => {
    const page = await ready();
    await page.user.click(bell());
    expect(screen.getByText("Nenhuma notificação por enquanto.")).toBeTruthy();
  });
});

describe("the settings", () => {
  const openSettings = async (page: Awaited<ReturnType<typeof ready>>) => {
    await page.user.click(bell());
    await page.user.click(screen.getByRole("button", { name: "Ajustes dos avisos" }));
  };

  it("Given a fresh browser, Then sound and vibration are on and the browser notice is off", async () => {
    vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default" }));
    const page = await ready();
    await openSettings(page);
    expect((screen.getByLabelText("Tocar um som") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Vibrar/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Aviso do navegador/) as HTMLInputElement).checked).toBe(false);
  });

  it("Given sound is turned off, When something arrives, Then it vibrates but does not chime, and the choice is kept", async () => {
    hiddenTab();
    const page = await ready();
    await openSettings(page);
    await page.user.click(screen.getByLabelText("Tocar um som"));
    page.push(flagged(5, "Sem som"));
    expect(started).toEqual([]);
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(window.localStorage.getItem("wa-panel-notification-settings") ?? "{}")).toMatchObject({
      sound: false,
      vibration: true,
      browser: false,
    });
  });

  it("Given vibration is turned off, When something arrives, Then it chimes but does not vibrate", async () => {
    hiddenTab();
    const page = await ready();
    await openSettings(page);
    await page.user.click(screen.getByLabelText(/Vibrar/));
    page.push(flagged(5, "Sem vibrar"));
    expect(started).toHaveLength(2);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("Given the browser notice is off, Then the permission is never asked", async () => {
    const request = vi.fn(() => Promise.resolve("granted"));
    vi.stubGlobal(
      "Notification",
      Object.assign(vi.fn(), { permission: "default", requestPermission: request }),
    );
    hiddenTab();
    const page = await ready();
    page.push(flagged(5, "Sem pedir permissão"));
    expect(request).not.toHaveBeenCalled();
  });

  it("Given the owner turns the browser notice on, Then the permission is asked and the notice shows when the tab is in the background", async () => {
    const shown = vi.fn(() => ({ close: vi.fn(), onclick: null }));
    const request = vi.fn(() => Promise.resolve("granted"));
    vi.stubGlobal(
      "Notification",
      Object.assign(shown, { permission: "default", requestPermission: request }),
    );
    hiddenTab();
    const page = await ready();
    await openSettings(page);
    await page.user.click(screen.getByLabelText(/Aviso do navegador/));
    expect(request).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText(/Aviso do navegador/) as HTMLInputElement).checked).toBe(true);

    Object.assign(shown, { permission: "granted" });
    page.push(flagged(5, "Veja isto"));
    expect(shown).toHaveBeenCalledWith("O assistente pede sua atenção", { body: "Veja isto", tag: "msg:m5" });
  });

  it("Given the notice of the browser is touched, Then the panel opens the detail page of that notification and marks it read", async () => {
    const notice: { onclick: (() => void) | null; close: ReturnType<typeof vi.fn> } = {
      onclick: null,
      close: vi.fn(),
    };
    // A constructor: `new Notification(...)` hands back the notice the test then touches.
    const shown = vi.fn(function noticeOfTheBrowser() {
      return notice;
    });
    vi.stubGlobal(
      "Notification",
      Object.assign(shown, { permission: "granted", requestPermission: vi.fn() }),
    );
    window.localStorage.setItem(
      "wa-panel-notification-settings",
      JSON.stringify({ sound: true, vibration: true, browser: true }),
    );
    hiddenTab();
    const page = await ready();
    page.push(flagged(5, "Veja isto"));
    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");

    act(() => notice.onclick?.());

    expect(window.location.hash).toBe("#/notificacao/msg%3Am5");
    expect(notice.close).toHaveBeenCalled();
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
  });

  it("Given the browser refuses the permission, Then the option stays off and says why", async () => {
    vi.stubGlobal(
      "Notification",
      Object.assign(vi.fn(), {
        permission: "default",
        requestPermission: vi.fn(() => Promise.resolve("denied")),
      }),
    );
    const page = await ready();
    await openSettings(page);
    await page.user.click(screen.getByLabelText(/Aviso do navegador/));
    expect((screen.getByLabelText(/Aviso do navegador/) as HTMLInputElement).checked).toBe(false);
    expect(await screen.findByText(/O navegador não deixou/)).toBeTruthy();
  });
});

describe("direct notifications of the assistant", () => {
  type Direct = { id: string; title?: string; text: string; messageId: string | null; at: number };
  const direct = (id: string, extra: Partial<Direct> = {}): Direct => ({
    id,
    text: "O contrato vence hoje",
    messageId: null,
    at: Date.now(),
    ...extra,
  });

  /** A fake panel whose notification list is whatever `held.items` is at the moment it is asked. */
  const withDirect = (items: Direct[]) => {
    const held = { items };
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () => json({ notifications: held.items });
    return { chat, held };
  };

  const announce = (id: string) =>
    act(() => FakeEventSource.last().emitChange({ type: "notification", notificationId: id }));

  it("Given the assistant sent a notification while this device was closed, When the panel opens, Then it is listed unread with the default title and makes no sound", async () => {
    hiddenTab();
    const { chat } = withDirect([direct("n1")]);
    const page = await ready(chat);

    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));
    await page.user.click(bell());
    const panel = screen.getByRole("dialog", { name: "Lista de notificações" });
    expect(within(panel).getByText("O assistente pede sua atenção")).toBeTruthy();
    expect(within(panel).getByText("O contrato vence hoje")).toBeTruthy();
    expect(started).toEqual([]);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("Given a notification arrives while the panel is open, When the stream says so, Then it is listed once with its title and it chimes", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));

    held.items = [direct("n2", { title: "Prazo curto", text: "Responder ao cliente" })];
    announce("n2");
    announce("n2");

    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));
    expect(started).toEqual([880, 1175]);
    await page.user.click(bell());
    expect(screen.getAllByText("Prazo curto")).toHaveLength(1);
    expect(screen.getByText("Responder ao cliente")).toBeTruthy();
  });

  it("Given the page is reloaded, When the same stored notification is read again, Then it is not listed twice and does not sound", async () => {
    hiddenTab();
    const { chat } = withDirect([direct("n3")]);
    await ready(chat);
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));
    document.body.innerHTML = "";
    const again = withDirect([direct("n3")]);
    const second = await ready(again.chat);
    await waitFor(() => expect(second.fake.count("GET /api/notifications")).toBeGreaterThan(0));

    expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida");
    expect(started).toEqual([]);
  });

  it("Given a notification tied to a message, When it is clicked, Then its page shows the text and leads to that message, and it is marked read", async () => {
    hiddenTab();
    const { chat } = withDirect([direct("n4", { text: "Veja esta resposta", messageId: "m5" })]);
    chat.messages = [message({ id: "m5", seq: 5, text: "Resposta do marceneiro" })];
    const page = await ready(chat);
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));

    await page.user.click(bell());
    await page.user.click(
      screen.getByRole("button", { name: /Abrir: O assistente pede sua atenção\. Veja esta resposta/ }),
    );
    await page.user.click(await screen.findByRole("button", { name: "Ver a mensagem no chat" }));

    await waitFor(() => expect(document.querySelector('[data-message-id="m5"]')).not.toBeNull());
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
  });

  it("Given a notification with no message, When it is clicked, Then its page opens, it is marked read, and the chat is one tap away", async () => {
    hiddenTab();
    const { chat } = withDirect([direct("n5")]);
    const page = await ready(chat);
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));

    await page.user.click(bell());
    await page.user.click(screen.getByRole("button", { name: /Abrir: O assistente pede sua atenção/ }));

    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações"));
    expect(screen.queryByRole("dialog", { name: "Lista de notificações" })).toBeNull();
    expect(window.location.hash).toBe("#/notificacao/notify%3An5");
    expect(await screen.findByRole("button", { name: "Abrir o chat" })).toBeTruthy();
  });
});

describe("urgent requests", () => {
  type Direct = {
    id: string;
    text: string;
    messageId: string | null;
    at: number;
    request?: {
      key: string;
      kind: string;
      expiresAt: number;
      state: "open" | "answered" | "expired" | "cancelled";
      settledAt: number | null;
    };
  };
  const urgent = (key: string, extra: Partial<NonNullable<Direct["request"]>> = {}): Direct => ({
    id: `req:${key}`,
    text: "Enviar uma mensagem ao grupo da família",
    messageId: null,
    at: Date.now(),
    request: {
      key,
      kind: "group_send",
      expiresAt: Date.now() + 15 * 60_000,
      state: "open",
      settledAt: null,
      ...extra,
    },
  });
  const withDirect = (items: Direct[]) => {
    const held = { items };
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () => json({ notifications: held.items });
    return { chat, held };
  };
  const announce = (id: string) =>
    act(() => FakeEventSource.last().emitChange({ type: "notification", notificationId: id }));
  const banner = () => screen.queryByRole("region", { name: "Pedidos que esperam você e vencem" });

  it("Given a request arrives while the panel is open, Then the alarm sounds with a long vibration and the banner says what, how long is left and where to answer", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));

    held.items = [urgent("group_send:g1")];
    announce("req:group_send:g1");

    await waitFor(() => expect(banner()).not.toBeNull());
    const region = banner() as HTMLElement;
    // By default the banner is one line: how many wait and the shortest deadline; the list opens on demand.
    expect(within(region).getByText(/1 pedido esperando resposta/)).toBeTruthy();
    expect(within(region).queryByRole("button", { name: "Abrir" })).toBeNull();
    fireEvent.click(within(region).getByRole("button", { name: "Ver os pedidos" }));
    // Once in the row and once in the line announced to a screen reader.
    expect(within(region).getAllByText("URGENTE: confirme o envio em grupo")).toHaveLength(2);
    expect(within(region).getByText("Enviar uma mensagem ao grupo da família")).toBeTruthy();
    expect(within(region).getByText("Abra para ver o pedido completo.")).toBeTruthy();
    expect(within(region).getByRole("button", { name: "Abrir" })).toBeTruthy();
    expect(within(region).getByText(/Faltam 1[45] min/)).toBeTruthy();
    expect(waves).toEqual(["square", "square", "square"]);
    expect(vibrate).toHaveBeenCalledWith([600, 200, 600, 200, 600, 200, 1000]);
  });

  it("Given an ordinary notification, Then it keeps the chime and the short vibration and no banner shows", async () => {
    hiddenTab();
    const page = await ready();
    page.push(flagged(5, "O orçamento do marceneiro chegou."));

    expect(waves).toEqual(["sine", "sine"]);
    expect(vibrate).toHaveBeenCalledWith([120, 70, 120]);
    expect(banner()).toBeNull();
  });

  it("Given the daemon says the request ended, When the list is read again, Then the banner goes and nothing sounds", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));
    held.items = [urgent("approval:a1", { kind: "approval" })];
    announce("req:approval:a1");
    await waitFor(() => expect(banner()).not.toBeNull());
    waves.length = 0;

    held.items = [urgent("approval:a1", { kind: "approval", state: "answered", settledAt: Date.now() })];
    announce("req:approval:a1");

    await waitFor(() => expect(banner()).toBeNull());
    expect(waves).toEqual([]);
    expect(bell().getAttribute("aria-label")).toBe("Notificações");
  });

  it("Given a request whose deadline passes, Then the banner goes by itself", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));
    held.items = [urgent("code:c1", { kind: "code", expiresAt: Date.now() + 1500 })];
    announce("req:code:c1");
    await waitFor(() => expect(banner()).not.toBeNull());

    await waitFor(() => expect(banner()).toBeNull(), { timeout: 4000 });
  });

  it("Given the panel opens with a request still waiting, Then it shows in the banner and makes no sound", async () => {
    hiddenTab();
    const { chat } = withDirect([urgent("group_send:g2")]);
    await ready(chat);

    await waitFor(() => expect(banner()).not.toBeNull());
    expect(waves).toEqual([]);
  });

  it("Given a short request of WhatsApp in the banner, When the owner presses Entendi, Then it leaves the banner", async () => {
    hiddenTab();
    const { chat } = withDirect([urgent("late:l1", { kind: "card", expiresAt: Date.now() + 40 * 60_000 })]);
    await ready(chat);
    await waitFor(() => expect(banner()).not.toBeNull());
    fireEvent.click(within(banner() as HTMLElement).getByRole("button", { name: "Ver os pedidos" }));

    fireEvent.click(within(banner() as HTMLElement).getByRole("button", { name: "Entendi" }));

    await waitFor(() => expect(banner()).toBeNull());
  });

  it("Given a session question with a day left, When it arrives, Then there is no banner, no alarm and no long vibration, and the bell lists it unread with its deadline", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));

    held.items = [urgent("question:q1", { kind: "question", expiresAt: Date.now() + 24 * 3_600_000 })];
    announce("req:question:q1");

    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));
    expect(banner()).toBeNull();
    expect(waves).toEqual(["sine", "sine"]);
    expect(vibrate).toHaveBeenCalledWith([120, 70, 120]);
    fireEvent.click(bell());
    expect(await screen.findByText("Uma sessão espera sua resposta")).toBeTruthy();
    expect(screen.getByText(/Responda até/)).toBeTruthy();
  });

  it("Given a session question with 30 minutes left, When it arrives, Then it is urgent: alarm and banner", async () => {
    hiddenTab();
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));

    held.items = [urgent("question:q2", { kind: "question", expiresAt: Date.now() + 30 * 60_000 })];
    announce("req:question:q2");

    await waitFor(() => expect(banner()).not.toBeNull());
    expect(waves).toEqual(["square", "square", "square"]);
  });

  it("Given thirty requests waiting, Then the banner is one line with the count and the shortest deadline, and the list opens on demand with the soonest first", async () => {
    hiddenTab();
    const items = Array.from({ length: 30 }, (_, index) =>
      urgent(`card:c${index}`, { kind: "card", expiresAt: Date.now() + (50 - index) * 60_000 }),
    );
    const { chat } = withDirect(items);
    await ready(chat);
    await waitFor(() => expect(banner()).not.toBeNull());
    const region = banner() as HTMLElement;

    expect(within(region).getByText(/30 pedidos esperando resposta/)).toBeTruthy();
    expect(within(region).getByText(/prazo mais curto: 2[01] min/)).toBeTruthy();
    expect(region.querySelectorAll(".urgent-row")).toHaveLength(0);

    fireEvent.click(within(region).getByRole("button", { name: "Ver os pedidos" }));
    const rows = region.querySelectorAll(".urgent-row");
    expect(rows).toHaveLength(30);
    expect(rows[0]?.getAttribute("data-first")).toBe("true");
    expect(rows[1]?.getAttribute("data-first")).toBeNull();
    expect(within(rows[0] as HTMLElement).getByText(/Faltam 2[01] min/)).toBeTruthy();
    fireEvent.click(within(region).getByRole("button", { name: "Recolher" }));
    expect(region.querySelectorAll(".urgent-row")).toHaveLength(0);
  });

  it("Given an approval of the chat, Then it is urgent too: alarm, banner with the open button, and gone once decided", async () => {
    hiddenTab();
    const page = await ready();
    page.push(
      event(7, {
        type: "approval.requested",
        approvalId: "ap2",
        summary: "Enviar a proposta ao cliente",
        destination: null,
        expiresAt: Date.now() + 10 * 60_000,
        messageId: "m7",
      } as never),
    );

    expect(waves).toEqual(["square", "square", "square"]);
    fireEvent.click(within(banner() as HTMLElement).getByRole("button", { name: "Ver os pedidos" }));
    expect(within(banner() as HTMLElement).getByRole("button", { name: "Abrir" })).toBeTruthy();
    expect(within(banner() as HTMLElement).getByText("Abra para ver o pedido completo.")).toBeTruthy();

    page.push(
      event(8, {
        type: "approval.resolved",
        approvalId: "ap2",
        decision: "approved",
        via: "whatsapp",
      } as never),
    );
    expect(banner()).toBeNull();
  });

  it("Given sound is turned off, When an urgent request arrives, Then the alarm stays quiet but the banner still shows", async () => {
    hiddenTab();
    window.localStorage.setItem(
      "wa-panel-notification-settings",
      JSON.stringify({ sound: false, vibration: true, browser: false }),
    );
    const { chat, held } = withDirect([]);
    const page = await ready(chat);
    await waitFor(() => expect(page.fake.count("GET /api/notifications")).toBe(1));
    held.items = [urgent("group_send:g3")];
    announce("req:group_send:g3");

    await waitFor(() => expect(banner()).not.toBeNull());
    expect(waves).toEqual([]);
  });
});
