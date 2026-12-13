import { fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { json, makeView } from "../../test/fakes.js";
import {
  act,
  createFakeChat,
  event,
  message,
  openSheet,
  renderChat,
  screen,
  waitFor,
} from "./chat-test-kit.js";
import { SWIPE } from "./swipe-reply.js";

const answer = message({
  id: "m1",
  seq: 1,
  role: "assistant",
  text: "A bancada fica em **cerca de dois mil**.",
});
const asked = message({ id: "m2", seq: 2, role: "owner", text: "Quanto custa a bancada?" });

const inSheet = () => within(document.querySelector(".chat-sheet") as HTMLElement);
const box = () => screen.getByRole("textbox", { name: "Mensagem para o assistente" });
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`) as HTMLElement;
const bubbleOf = (id: string) => rowOf(id).querySelector<HTMLElement>("[data-message-bubble]") as HTMLElement;

async function open(chat = createFakeChat({ messages: [answer, asked] })) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  await openSheet(page);
  return page;
}

let restore: (() => void) | null = null;
/** A phone with a finger: narrow screen and coarse pointer. */
function pretendTouch() {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 860px") || query.includes("pointer: coarse"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
    onchange: null,
  })) as typeof window.matchMedia;
  restore = () => {
    window.matchMedia = original;
  };
}
afterEach(() => {
  restore?.();
  restore = null;
  vi.useRealTimers();
});

const touch = (target: Element, type: "pointerDown" | "pointerMove" | "pointerUp", x: number, y = 100) =>
  fireEvent[type](target, { pointerType: "touch", pointerId: 1, clientX: x, clientY: y, isPrimary: true });

describe("the options of a message on a desktop (AC-C-49, AC-C-51)", () => {
  it("Given an assistant message with text, Then the arrow opens a menu with the actions that apply", async () => {
    await open();
    const arrow = within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" });
    fireEvent.click(arrow);
    const menu = await screen.findByRole("menu", { name: "Opções da mensagem" });
    const names = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(names).toEqual(["Responder", "Copiar texto", "Copiar como Markdown", "Fixar no topo"]);
  });

  it("Given a message with a file and a subject, Then the menu adds Baixar anexo and Ver no assunto", async () => {
    const file = {
      id: "f1",
      hash: "a".repeat(64),
      name: "planta.pdf",
      mime: "application/pdf",
      size: 100,
      kind: "document" as const,
      origin: "assistant" as const,
      available: true,
    };
    await open(
      createFakeChat({
        messages: [message({ id: "m1", seq: 1, text: "Segue", attachments: [file], subjectId: "s-kitchen" })],
      }),
    );
    fireEvent.click(within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" }));
    const menu = await screen.findByRole("menu");
    const names = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(names).toEqual([
      "Responder",
      "Copiar texto",
      "Copiar como Markdown",
      "Baixar anexo",
      "Fixar no topo",
      "Ver no assunto",
    ]);
  });

  it("Given an approval card, Then the menu has no Responder", async () => {
    await open(
      createFakeChat({
        messages: [
          message({
            id: "m1",
            seq: 1,
            text: "Posso enviar?",
            cards: [
              {
                kind: "approval",
                approvalId: "ap1",
                summary: "Enviar o orçamento à Ana",
                destination: "Ana",
                expiresAt: 1_700_000_900_000,
                state: "resolved",
                via: null,
              } as never,
            ],
          }),
        ],
      }),
    );
    fireEvent.click(within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Responder" })).not.toBeInTheDocument();
  });

  it("Given the keyboard, Then Tab reaches the message, the arrows walk, Enter opens the menu and Esc closes it", async () => {
    const page = await open();
    bubbleOf("m1").focus();
    fireEvent.keyDown(bubbleOf("m1"), { key: "ArrowDown" });
    expect(bubbleOf("m2")).toHaveFocus();
    fireEvent.keyDown(bubbleOf("m2"), { key: "ArrowUp" });
    expect(bubbleOf("m1")).toHaveFocus();
    fireEvent.keyDown(bubbleOf("m1"), { key: "Enter" });
    const menu = await screen.findByRole("menu", { name: "Opções da mensagem" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0] as HTMLElement, { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1] as HTMLElement, { key: "End" });
    expect(items.at(-1)).toHaveFocus();
    fireEvent.keyDown(items.at(-1) as HTMLElement, { key: "Home" });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0] as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(bubbleOf("m1")).toHaveFocus();
    // The chat itself is still open after that Esc.
    expect(screen.getByRole("complementary", { name: "Chat com o assistente" })).toBeInTheDocument();
    expect(page.chat.sent).toHaveLength(0);
  });

  it("Given the menu key, Then the menu opens too", async () => {
    await open();
    fireEvent.keyDown(bubbleOf("m1"), { key: "ContextMenu" });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });
});

describe("quoting a message (AC-C-44 to AC-C-48)", () => {
  async function reply(id = "m1") {
    fireEvent.click(within(rowOf(id)).getByRole("button", { name: "Opções da mensagem" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Responder" }));
  }

  it("Given Responder, Then the bar shows the author and the excerpt, and the message goes with replyToId", async () => {
    const chat = createFakeChat({ messages: [answer, asked] });
    const page = await open(chat);
    await reply("m1");
    const bar = await screen.findByRole("region", { name: "Mensagem citada" });
    expect(within(bar).getByText("Assistente")).toBeInTheDocument();
    expect(within(bar).getByText(/A bancada fica em/)).toBeInTheDocument();
    expect(box()).toHaveFocus();
    await page.user.type(box(), "E a instalação?");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "E a instalação?", replyToId: "m1" });
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
  });

  it("Given a quote of the owner's own message, Then the author is Você", async () => {
    await open();
    await reply("m2");
    const bar = await screen.findByRole("region", { name: "Mensagem citada" });
    expect(within(bar).getByText("Você")).toBeInTheDocument();
  });

  it("Given a quote, When another message is quoted, Then it replaces the first (one at a time)", async () => {
    await open();
    await reply("m1");
    await reply("m2");
    expect(screen.getAllByRole("region", { name: "Mensagem citada" })).toHaveLength(1);
    expect(
      within(screen.getByRole("region", { name: "Mensagem citada" })).getByText("Você"),
    ).toBeInTheDocument();
  });

  it("Given a quote, Then the close button and Esc drop it, and Esc does not close the chat the first time", async () => {
    await open();
    await reply("m1");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar a resposta" }));
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
    await reply("m1");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Chat com o assistente" })).toBeInTheDocument();
  });

  it("Given a quoted message in a bubble, When its excerpt is tapped, Then the original page is fetched and highlighted", async () => {
    const reply = message({
      id: "m9",
      seq: 9,
      role: "owner",
      text: "E a instalação?",
      replyTo: { id: "m1", excerpt: "A bancada fica em cerca de dois mil." },
    });
    const chat = createFakeChat({ messages: [reply] });
    chat.around.m1 = [answer, reply];
    const page = await open(chat);
    expect(rowOf("m1")).toBeNull();
    fireEvent.click(within(rowOf("m9")).getByRole("button", { name: "Ir para a mensagem citada" }));
    await waitFor(() => expect(rowOf("m1")).not.toBeNull());
    expect(page.fake.calls.some((call) => call.url.searchParams.get("around") === "m1")).toBe(true);
    await waitFor(() => expect(rowOf("m1")).toHaveAttribute("data-highlight", "true"));
    expect(bubbleOf("m1")).toHaveFocus();
  });

  it("Given the original is gone, Then the screen says so and the excerpt stops being a button", async () => {
    const reply = message({
      id: "m9",
      seq: 9,
      role: "owner",
      text: "E a instalação?",
      replyTo: { id: "gone", excerpt: "Texto antigo" },
    });
    const chat = createFakeChat({ messages: [reply] });
    await open(chat);
    fireEvent.click(within(rowOf("m9")).getByRole("button", { name: "Ir para a mensagem citada" }));
    expect(await screen.findByText("Não encontrei a mensagem citada.")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(rowOf("m9")).queryByRole("button", { name: "Ir para a mensagem citada" })).toBeNull(),
    );
    expect(within(rowOf("m9")).getByText("mensagem original indisponível")).toBeInTheDocument();
    expect(within(rowOf("m9")).getByText("Texto antigo")).toBeInTheDocument();
  });
});

describe("pinning messages (AC-C-50)", () => {
  it("Given Fixar no topo, Then the strip shows it, tapping the strip goes to it, and Tirar dos fixados removes it", async () => {
    const chat = createFakeChat({ messages: [answer, asked] });
    await open(chat);
    fireEvent.click(within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fixar no topo" }));
    const strip = await screen.findByRole("region", { name: "Mensagens fixadas" });
    expect(within(strip).getByRole("button", { name: /Fixada, Assistente: A bancada/ })).toBeInTheDocument();
    expect(await screen.findByText("Mensagem fixada.")).toBeInTheDocument();
    fireEvent.click(within(strip).getByRole("button", { name: /Fixada, Assistente/ }));
    await waitFor(() => expect(rowOf("m1")).toHaveAttribute("data-highlight", "true"));
    fireEvent.click(within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Tirar dos fixados" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Mensagens fixadas" })).not.toBeInTheDocument(),
    );
    expect(chat.pins).toHaveLength(0);
  });

  it("Given three pins already, Then the fourth says why it was refused", async () => {
    const chat = createFakeChat({ messages: [answer, asked] });
    chat.pinsMax = 0;
    await open(chat);
    fireEvent.click(within(rowOf("m1")).getByRole("button", { name: "Opções da mensagem" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fixar no topo" }));
    expect(
      await screen.findByText("Já há 3 mensagens fixadas. Solte uma para fixar outra."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Mensagens fixadas" })).not.toBeInTheDocument();
  });

  it("Given the assistant pins from elsewhere, Then the event marks the message and the strip follows", async () => {
    const chat = createFakeChat({ messages: [answer, asked] });
    const page = await open(chat);
    chat.state = {
      ...chat.state,
      pins: [{ messageId: "m1", seq: 1, role: "assistant", excerpt: "A bancada", pinnedAt: 5 }],
    };
    page.push(event(7, { type: "message.pinned", messageId: "m1" }));
    expect(await screen.findByRole("region", { name: "Mensagens fixadas" })).toBeInTheDocument();
    await waitFor(() => expect(bubbleOf("m1")).toHaveAttribute("data-pinned", "true"));
  });
});

describe("the report card (AC-C-33)", () => {
  it("Given a report card, When it is opened, Then it shows the isolated frame", async () => {
    const chat = createFakeChat({
      messages: [
        message({
          id: "m1",
          seq: 1,
          text: "Montei o comparativo.",
          cards: [{ kind: "view", viewId: "v-html", title: "Comparativo" } as never],
        }),
      ],
    });
    chat.routes["GET /api/views/v-html"] = () =>
      json({ view: makeView({ id: "v-html", title: "Comparativo", format: "html" }) });
    const page = await open(chat);
    await page.user.click(screen.getByRole("button", { name: "Abrir o relatório Comparativo" }));
    const frame = await screen.findByTitle("Vista: Comparativo");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox") ?? "").not.toContain("allow-same-origin");
  });
});

describe("the drag-right gesture on a phone (AC-C-44, AC-C-45)", () => {
  it("Given a drag past the threshold, Then the quote goes to the box, the icon fills and the bubble returns", async () => {
    pretendTouch();
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    await open();
    expect(within(rowOf("m1")).queryByRole("button", { name: "Opções da mensagem" })).toBeNull();
    const row = rowOf("m1");
    touch(row, "pointerDown", 100);
    touch(row, "pointerMove", 108);
    touch(row, "pointerMove", 140);
    touch(row, "pointerMove", 100 + 40 + 2 * SWIPE.MAX_OFFSET_PX + 6);
    const wrap = row.querySelector<HTMLElement>(".chat-bubble-wrap") as HTMLElement;
    expect(wrap.style.transform).toBe(`translateX(${SWIPE.MAX_OFFSET_PX}px)`);
    expect(row.style.getPropertyValue("--swipe-progress")).toBe("1");
    expect(vibrate).toHaveBeenCalledTimes(1);
    touch(row, "pointerUp", 100 + 40 + 2 * SWIPE.MAX_OFFSET_PX + 6);
    expect(await screen.findByRole("region", { name: "Mensagem citada" })).toBeInTheDocument();
    expect(wrap.style.transform).toBe("");
    expect(box()).toHaveFocus();
  });

  it("Given a short drag, Then nothing is quoted and the bubble goes back", async () => {
    pretendTouch();
    await open();
    const row = rowOf("m1");
    touch(row, "pointerDown", 100);
    touch(row, "pointerMove", 130);
    touch(row, "pointerMove", 150);
    touch(row, "pointerUp", 150);
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
    expect(row.querySelector<HTMLElement>(".chat-bubble-wrap")?.style.transform).toBe("");
  });

  it("Given a drag that starts at the left edge or goes up and down, Then it does not start", async () => {
    pretendTouch();
    await open();
    const row = rowOf("m1");
    touch(row, "pointerDown", SWIPE.EDGE_ZONE_PX - 4);
    touch(row, "pointerMove", 200);
    touch(row, "pointerUp", 200);
    touch(row, "pointerDown", 100, 100);
    touch(row, "pointerMove", 104, 150);
    touch(row, "pointerMove", 230, 152);
    touch(row, "pointerUp", 230, 152);
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
  });

  it("Given a finger kept still for half a second, Then the options open in a bottom sheet", async () => {
    pretendTouch();
    await open();
    vi.useFakeTimers();
    touch(rowOf("m1"), "pointerDown", 100);
    act(() => {
      vi.advanceTimersByTime(SWIPE.LONG_PRESS_MS + 20);
    });
    vi.useRealTimers();
    const menu = await screen.findByRole("menu", { name: "Opções da mensagem" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Responder" }));
    expect(await screen.findByRole("region", { name: "Mensagem citada" })).toBeInTheDocument();
  });

  it("Given a mouse, Then the drag does nothing", async () => {
    await open();
    const row = rowOf("m1");
    fireEvent.pointerDown(row, { pointerType: "mouse", pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(row, { pointerType: "mouse", pointerId: 1, clientX: 230, clientY: 100 });
    fireEvent.pointerUp(row, { pointerType: "mouse", pointerId: 1, clientX: 230, clientY: 100 });
    expect(screen.queryByRole("region", { name: "Mensagem citada" })).not.toBeInTheDocument();
  });
});
