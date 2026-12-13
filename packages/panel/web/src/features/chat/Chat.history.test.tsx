import { fireEvent, within } from "@testing-library/react";
import { CHAT_LIMITS, type ChatMessage } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { formatClock } from "../../i18n/time.js";
import { createFakeChat, event, message, openSheet, renderChat, screen, waitFor } from "./chat-test-kit.js";

/** A conversation of `count` messages, the owner and the assistant taking turns, with distinct texts. */
function conversation(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = index + 1;
    return message({
      id: `m${seq}`,
      seq,
      role: seq % 2 === 1 ? "owner" : "assistant",
      text: `Mensagem número ${seq} da conversa`,
    });
  });
}

const inSheet = () => within(document.querySelector(".chat-sheet") as HTMLElement);
const list = () => document.querySelector<HTMLElement>(".chat-list") as HTMLElement;

async function open(chat = createFakeChat({ messages: conversation(4) })) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  await openSheet(page);
  return page;
}

async function openMenuItem(page: Awaited<ReturnType<typeof open>>, name: string) {
  await page.user.click(inSheet().getByRole("button", { name: "Opções do chat" }));
  await page.user.click(await screen.findByRole("menuitem", { name }));
}

describe("the line that marks a restart of the session (AC-C-52)", () => {
  it("Given a rotation with a summary, Then a quiet line says when the conversation was summarised", async () => {
    const page = await open();
    const at = 1_700_000_500_000;
    page.push({ ...event(10, { type: "context.rotated", summaryAt: at }), at });
    expect(await inSheet().findByText(`Conversa resumida às ${formatClock(at)}`)).toBeTruthy();
  });

  it("Given a rotation without a summary, Then the line says it is a new conversation", async () => {
    const page = await open();
    const at = 1_700_000_500_000;
    page.push({ ...event(10, { type: "context.rotated", summaryAt: null }), at });
    expect(await inSheet().findByText(`Nova conversa às ${formatClock(at)}`)).toBeTruthy();
  });

  it("Given the line comes after the messages that were there, Then it sits after the last of them and before the next", async () => {
    const page = await open();
    page.push({ ...event(10, { type: "context.rotated", summaryAt: 1 }), at: 1_700_000_500_000 });
    page.push(
      event(11, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m5", seq: 5, text: "Depois da rotação" }),
      }),
    );
    const rows = [...list().querySelectorAll(".chat-items > li")].map((row) => row.textContent ?? "");
    const line = rows.findIndex((text) => text.startsWith("Conversa resumida"));
    const after = rows.findIndex((text) => text.includes("Depois da rotação"));
    const before = rows.findIndex((text) => text.includes("Mensagem número 4"));
    expect(before).toBeLessThan(line);
    expect(line).toBeLessThan(after);
  });

  it("Given a stored system message that marks a rotation, Then history shows the same line at its place", async () => {
    const at = 1_700_001_000_000;
    const marker = message({
      id: "m3",
      seq: 3,
      role: "system",
      at,
      cards: [{ kind: "notice", code: "context_summarized", text: "" }],
    });
    const chat = createFakeChat({
      messages: [
        message({ id: "m1", seq: 1, role: "owner", text: "Antes" }),
        message({ id: "m2", seq: 2, text: "Resposta antiga" }),
        marker,
        message({ id: "m4", seq: 4, role: "owner", text: "Depois" }),
      ],
    });
    await open(chat);
    const line = await inSheet().findByText(`Conversa resumida às ${formatClock(at)}`);
    expect(line.previousElementSibling?.textContent).toContain("Resposta antiga");
    expect(line.nextElementSibling?.textContent).toContain("Depois");
  });

  it("Given a stored marker of a restart without summary, Then the line says it is a new conversation", async () => {
    const at = 1_700_001_000_000;
    const chat = createFakeChat({
      messages: [
        message({ id: "m1", seq: 1, role: "owner", text: "Antes" }),
        message({
          id: "m2",
          seq: 2,
          role: "system",
          at,
          cards: [{ kind: "notice", code: "context_rotated", text: "" }],
        }),
      ],
    });
    await open(chat);
    expect(await inSheet().findByText(`Nova conversa às ${formatClock(at)}`)).toBeTruthy();
  });

  it("Given the event and the stored marker of the same rotation, Then the line is drawn once", async () => {
    const at = 1_700_001_000_000;
    const chat = createFakeChat({ messages: conversation(2) });
    const page = await open(chat);
    page.push({ ...event(10, { type: "context.rotated", summaryAt: at }), at });
    page.push({
      ...event(11, {
        type: "message.accepted",
        clientId: "x",
        message: message({
          id: "m3",
          seq: 3,
          role: "system",
          at: at + 1,
          cards: [{ kind: "notice", code: "context_summarized", text: "" }],
        }),
      }),
    });
    expect(inSheet().getAllByText(/^Conversa resumida às/)).toHaveLength(1);
  });
});

describe("the summary of the conversation (AC-C-52, AC-C-55)", () => {
  const summary = {
    text: "Decidimos o piso.\nFalta o orçamento da **bancada** <b>agora</b>.",
    at: 1_700_000_200_000,
    edited: false,
  };

  async function openSummary(chat: ReturnType<typeof createFakeChat>) {
    const page = await open(chat);
    await openMenuItem(page, "Resumo da conversa");
    return { page, dialog: await screen.findByRole("dialog", { name: "Resumo da conversa" }) };
  }

  it("Given a summary, Then the dialog shows its text as plain text, marked as written by the assistant, with its date", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { dialog } = await openSummary(chat);
    const text = await within(dialog).findByLabelText("Texto do resumo");
    expect(text.textContent).toBe(summary.text);
    expect(text.querySelector("b, strong")).toBeNull();
    expect(within(dialog).getByText("Escrito pelo assistente")).toBeTruthy();
    expect(within(dialog).getByText(/^Resumo de /)).toBeTruthy();
  });

  it("Given no summary, Then the dialog says so and offers neither edit nor delete", async () => {
    const { dialog } = await openSummary(createFakeChat({ messages: conversation(2) }));
    expect(await within(dialog).findByText(/Ainda não há resumo/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Editar" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Apagar o resumo" })).toBeNull();
  });

  it("Given the owner edits and saves, Then the new text goes with PUT and the summary is marked as corrected by the owner", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { page, dialog } = await openSummary(chat);
    await page.user.click(await within(dialog).findByRole("button", { name: "Editar" }));
    const field = within(dialog).getByRole("textbox", { name: "Texto do resumo" });
    await page.user.clear(field);
    await page.user.type(field, "Piso escolhido");
    expect(within(dialog).getByText("14 de 8000 caracteres")).toBeTruthy();
    await page.user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await within(dialog).findByText("Corrigido por você");
    expect(chat.summaryPuts).toEqual(["Piso escolhido"]);
    expect(within(dialog).getByLabelText("Texto do resumo").textContent).toBe("Piso escolhido");
  });

  it("Given a text over the limit or empty, Then Salvar is off and the problem is said", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { page, dialog } = await openSummary(chat);
    await page.user.click(await within(dialog).findByRole("button", { name: "Editar" }));
    const field = within(dialog).getByRole("textbox", { name: "Texto do resumo" });
    fireEvent.change(field, { target: { value: "x".repeat(CHAT_LIMITS.summaryMax + 1) } });
    expect((within(dialog).getByRole("button", { name: "Salvar" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByRole("alert").textContent).toContain(String(CHAT_LIMITS.summaryMax));
    fireEvent.change(field, { target: { value: "   " } });
    expect((within(dialog).getByRole("button", { name: "Salvar" }) as HTMLButtonElement).disabled).toBe(true);
    expect(chat.summaryPuts).toEqual([]);
  });

  it("Given the owner deletes it, Then a confirmation comes first and only the confirmation sends the delete", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { page, dialog } = await openSummary(chat);
    await page.user.click(await within(dialog).findByRole("button", { name: "Apagar o resumo" }));
    expect(chat.summaryDeletes).toBe(0);
    await page.user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(chat.summaryDeletes).toBe(0);
    await page.user.click(within(dialog).getByRole("button", { name: "Apagar o resumo" }));
    await page.user.click(within(dialog).getByRole("button", { name: "Apagar" }));
    await within(dialog).findByText("Resumo apagado.");
    expect(chat.summaryDeletes).toBe(1);
    expect(within(dialog).getByText(/Ainda não há resumo/)).toBeTruthy();
  });

  it("Given the save or the delete fails, Then the owner is told and the text stays", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { page, dialog } = await openSummary(chat);
    await page.user.click(await within(dialog).findByRole("button", { name: "Editar" }));
    const field = within(dialog).getByRole("textbox", { name: "Texto do resumo" });
    await page.user.type(field, " mais");
    chat.summaryError = true;
    await page.user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    expect(await within(dialog).findByText("Não foi possível salvar o resumo. Tente de novo.")).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toContain(" mais");
  });

  it("Given the summary changes on another tab, Then the open dialog reads the new text", async () => {
    const chat = createFakeChat({
      messages: conversation(2),
      state: { summary: { at: summary.at, edited: false } },
    });
    chat.summary = summary;
    const { page, dialog } = await openSummary(chat);
    await within(dialog).findByLabelText("Texto do resumo");
    chat.summary = { text: "Texto novo vindo de fora", at: summary.at + 5000, edited: true };
    chat.state = { ...chat.state, summary: { at: chat.summary.at, edited: true } };
    page.push(event(20, { type: "summary.updated", at: chat.summary.at } as never));
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Texto do resumo").textContent).toBe("Texto novo vindo de fora"),
    );
    expect(within(dialog).getByText("Corrigido por você")).toBeTruthy();
  });

  it("Given the summary window is open, Then Escape closes the window and leaves the chat open", async () => {
    const { page } = await openSummary(createFakeChat({ messages: conversation(2) }));
    await page.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Resumo da conversa" })).toBeNull());
    expect(document.querySelector(".chat-sheet")).not.toBeNull();
  });

  it("Given the context use is reported, Then the dialog shows it as a discreet detail", async () => {
    const chat = createFakeChat({ messages: conversation(2), state: { contextPercent: 47.6 } });
    const { dialog } = await openSummary(chat);
    expect(await within(dialog).findByText("Uso do contexto do assistente: 48%")).toBeTruthy();
    // The detail lives in this window only; the main screen of the chat does not carry it.
    expect(screen.queryAllByText(/Uso do contexto/)).toHaveLength(1);
    expect(inSheet().queryAllByText(/Uso do contexto/)).toHaveLength(0);
  });
});

describe("search in the conversation (AC-C-57)", () => {
  async function openSearch(chat: ReturnType<typeof createFakeChat>) {
    const page = await open(chat);
    await openMenuItem(page, "Buscar na conversa");
    return { page, dialog: await screen.findByRole("dialog", { name: "Buscar na conversa" }) };
  }

  it("Given the search window is open, Then Escape closes the window and leaves the chat open", async () => {
    const { page } = await openSearch(createFakeChat({ messages: conversation(2) }));
    await page.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Buscar na conversa" })).toBeNull());
    expect(document.querySelector(".chat-sheet")).not.toBeNull();
  });

  it("Given a word, Then the hits show who, when and the excerpt, and the count is announced", async () => {
    const chat = createFakeChat({ messages: conversation(6) });
    const { page, dialog } = await openSearch(chat);
    await page.user.type(within(dialog).getByRole("searchbox", { name: "Buscar nas mensagens" }), "número 3");
    await page.user.click(within(dialog).getByRole("button", { name: "Buscar" }));
    const results = await within(dialog).findByRole("list", { name: "Resultados da busca" });
    expect(within(results).getAllByRole("button")).toHaveLength(1);
    expect(within(results).getByText("Mensagem número 3 da conversa")).toBeTruthy();
    expect(within(dialog).getAllByText("1 mensagem encontrada").length).toBeGreaterThan(0);
    expect(chat.searches).toEqual(["número 3"]);
  });

  it("Given the words look like a command or markup, Then they are sent as they are and nothing is run", async () => {
    const chat = createFakeChat({ messages: conversation(2) });
    const { page, dialog } = await openSearch(chat);
    await page.user.type(within(dialog).getByRole("searchbox"), "/new <b>x</b>{enter}");
    await within(dialog).findByText("Nenhuma mensagem encontrada.", { selector: "p:not(.sr-only)" });
    expect(chat.searches).toEqual(["/new <b>x</b>"]);
    expect(chat.newConversations).toBe(0);
  });

  it("Given no hit, Then it says so; given the search fails, Then it says that and a new try works", async () => {
    const chat = createFakeChat({ messages: conversation(2) });
    const { page, dialog } = await openSearch(chat);
    const box = within(dialog).getByRole("searchbox");
    chat.searchError = true;
    await page.user.type(box, "zzz{enter}");
    expect(await within(dialog).findByText("Não foi possível buscar agora. Tente de novo.")).toBeTruthy();
    chat.searchError = false;
    await page.user.click(within(dialog).getByRole("button", { name: "Buscar" }));
    await within(dialog).findByText("Nenhuma mensagem encontrada.", { selector: "p:not(.sr-only)" });
  });

  it("Given the arrow keys, Then they move from the box to the hits and back", async () => {
    const chat = createFakeChat({ messages: conversation(6) });
    const { page, dialog } = await openSearch(chat);
    const box = within(dialog).getByRole("searchbox");
    await page.user.type(box, "Mensagem{enter}");
    const hits = await within(dialog).findAllByRole("button", { name: /^Abrir a mensagem/ });
    expect(hits.length).toBe(6);
    box.focus();
    await page.user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(hits[0]);
    await page.user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(hits[1]);
    await page.user.keyboard("{ArrowUp}{ArrowUp}");
    expect(document.activeElement).toBe(box);
  });

  it("Given a hit that is not loaded, Then it opens in context with a page around it and is highlighted for 1.5 s", async () => {
    const chat = createFakeChat({ messages: conversation(120) });
    chat.pageSize = 50;
    const { page, dialog } = await openSearch(chat);
    expect(document.querySelector('[data-message-id="m3"]')).toBeNull();
    await page.user.type(within(dialog).getByRole("searchbox"), "número 3 da{enter}");
    await page.user.click(
      await within(dialog).findByRole("button", { name: /Abrir a mensagem.*número 3 da conversa/ }),
    );
    await waitFor(() => expect(document.querySelector('[data-message-id="m3"]')).not.toBeNull());
    expect(chat.historyQueries.some((query) => query.around === "m3")).toBe(true);
    await waitFor(() =>
      expect(document.querySelector('[data-message-id="m3"]')?.getAttribute("data-highlight")).toBe("true"),
    );
    await waitFor(
      () =>
        expect(document.querySelector('[data-message-id="m3"]')?.getAttribute("data-highlight")).toBeNull(),
      { timeout: 3000 },
    );
    // The window is away from the newest messages: the way back is offered.
    expect(inSheet().getByRole("button", { name: /Voltar às mensagens mais recentes/ })).toBeTruthy();
  });

  it("Given the owner goes back to the newest messages, Then the list holds the end of the conversation again", async () => {
    const chat = createFakeChat({ messages: conversation(120) });
    chat.pageSize = 50;
    const { page, dialog } = await openSearch(chat);
    await page.user.type(within(dialog).getByRole("searchbox"), "número 3 da{enter}");
    await page.user.click(
      await within(dialog).findByRole("button", { name: /Abrir a mensagem.*número 3 da conversa/ }),
    );
    await waitFor(() => expect(document.querySelector('[data-message-id="m3"]')).not.toBeNull());
    await page.user.click(inSheet().getByRole("button", { name: /Voltar às mensagens mais recentes/ }));
    await waitFor(() => expect(document.querySelector('[data-message-id="m120"]')).not.toBeNull());
    expect(document.querySelector('[data-message-id="m3"]')).toBeNull();
    expect(inSheet().queryByRole("button", { name: /Voltar às mensagens mais recentes/ })).toBeNull();
  });
});

describe("infinite scroll backwards (AC-C-57)", () => {
  /** Gives the list a height that follows its content, so the reading place can be measured without a layout. */
  function measure(element: HTMLElement) {
    Object.defineProperty(element, "scrollHeight", {
      configurable: true,
      get: () => element.querySelectorAll("[data-message-id]").length * 100,
    });
  }

  async function openLong(total: number) {
    const chat = createFakeChat({ messages: conversation(total) });
    chat.pageSize = CHAT_LIMITS.historyLimitDefault;
    const page = await open(chat);
    measure(list());
    return { chat, page };
  }

  const shown = () => document.querySelectorAll("[data-message-id]").length;
  const scrollToTop = () => {
    list().scrollTop = 0;
    fireEvent.scroll(list());
  };

  it("Given more than a page, Then the newest 50 show with the way to older ones and no start-of-conversation mark", async () => {
    await openLong(120);
    expect(shown()).toBe(50);
    expect(inSheet().getByRole("button", { name: "Carregar mensagens anteriores" })).toBeTruthy();
    expect(inSheet().queryByText("Início da conversa")).toBeNull();
  });

  it("Given the owner scrolls to the top, Then the page before comes with before = the first seq and limit 50", async () => {
    const { chat } = await openLong(120);
    scrollToTop();
    await waitFor(() => expect(shown()).toBe(100));
    const asked = chat.historyQueries.find((query) => query.before !== undefined);
    expect(asked).toEqual({ before: "71", limit: "50" });
  });

  it("Given a page joins above, Then the reading place does not jump (the offset grows by what was added)", async () => {
    await openLong(120);
    list().scrollTop = 40;
    fireEvent.scroll(list());
    await waitFor(() => expect(shown()).toBe(100));
    // 50 rows of 100 px joined above: the same message stays at the same place on screen.
    expect(list().scrollTop).toBe(40 + 50 * 100);
  });

  it("Given the last page is read, Then the start of the conversation is marked and nothing more is asked", async () => {
    const { chat } = await openLong(120);
    scrollToTop();
    await waitFor(() => expect(shown()).toBe(100));
    scrollToTop();
    await waitFor(() => expect(shown()).toBe(120));
    expect(await inSheet().findByText("Início da conversa")).toBeTruthy();
    const before = chat.historyQueries.length;
    scrollToTop();
    expect(chat.historyQueries.length).toBe(before);
    expect(inSheet().queryByRole("button", { name: "Carregar mensagens anteriores" })).toBeNull();
  });

  it("Given the read fails, Then the owner is told and a new try loads the page", async () => {
    const { chat, page } = await openLong(120);
    chat.olderError = true;
    scrollToTop();
    expect(await inSheet().findByText(/Não foi possível carregar as mensagens anteriores/)).toBeTruthy();
    chat.olderError = false;
    await page.user.click(inSheet().getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(shown()).toBe(100));
  });

  it("Given a short conversation that fits, Then the button loads older messages without a scroll", async () => {
    const { page } = await openLong(70);
    await page.user.click(inSheet().getByRole("button", { name: "Carregar mensagens anteriores" }));
    await waitFor(() => expect(shown()).toBe(70));
  });

  it("Given one request is running, Then scrolling again does not ask twice", async () => {
    const { chat } = await openLong(170);
    scrollToTop();
    scrollToTop();
    scrollToTop();
    await waitFor(() => expect(shown()).toBe(100));
    expect(chat.historyQueries.filter((query) => query.before !== undefined)).toHaveLength(1);
  });

  it("Given a rotation in the middle of the conversation, Then the whole history is still read back through it, line included", async () => {
    const messages = conversation(150).map((entry) =>
      entry.seq === 75
        ? message({
            id: "m75",
            seq: 75,
            role: "system",
            at: entry.at,
            cards: [{ kind: "notice", code: "context_summarized", text: "" }],
          })
        : entry,
    );
    const chat = createFakeChat({ messages });
    chat.pageSize = CHAT_LIMITS.historyLimitDefault;
    await open(chat);
    measure(list());
    scrollToTop();
    await waitFor(() => expect(document.querySelector('[data-message-id="m75"]')).not.toBeNull());
    expect(document.querySelector('[data-message-id="m30"]')).toBeNull();
    scrollToTop();
    await waitFor(() => expect(document.querySelector('[data-message-id="m30"]')).not.toBeNull());
    expect(inSheet().getAllByText(/^Conversa resumida às/)).toHaveLength(1);
  });
});
