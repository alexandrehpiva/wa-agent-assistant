import { fireEvent, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeChat, event, message, openSheet, renderChat, screen, waitFor } from "./chat-test-kit.js";

const answer = message({ id: "m1", seq: 1, role: "assistant", text: "A bancada fica em dois mil." });
const asked = message({ id: "m2", seq: 2, role: "owner", text: "Quanto custa a bancada?" });
const later = message({ id: "m3", seq: 3, role: "assistant", text: "Prazo de entrega: duas semanas." });

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`) as HTMLElement;

async function open(chat = createFakeChat({ messages: [answer, asked, later] })) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  await openSheet(page);
  return page;
}

async function openPicker(id: string) {
  fireEvent.click(within(rowOf(id)).getByRole("button", { name: "Opções da mensagem" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Marcar com flags" }));
  return screen.findByRole("dialog", { name: "Flags da mensagem" });
}

async function openFilter(page: Awaited<ReturnType<typeof open>>) {
  await page.user.click(
    within(document.querySelector(".chat-sheet") as HTMLElement).getByRole("button", {
      name: "Opções do chat",
    }),
  );
  await page.user.click(await screen.findByRole("menuitem", { name: "Filtrar por flag" }));
  return screen.findByRole("dialog", { name: "Filtrar por flag" });
}

describe("flags on a message", () => {
  it("Given a message, When two flags are picked, Then the server is called and the message shows each with its name", async () => {
    const chat = createFakeChat({ messages: [answer, asked, later] });
    await open(chat);

    const picker = await openPicker("m1");
    fireEvent.click(within(picker).getByRole("button", { name: /Decisão/ }));
    fireEvent.click(within(picker).getByRole("button", { name: /Importante/ }));

    await waitFor(() => expect(chat.flagCalls).toHaveLength(2));
    expect(chat.flagCalls.map((call) => [call.flag, call.on])).toEqual([
      ["decision", true],
      ["important", true],
    ]);
    const marks = within(within(rowOf("m1")).getByRole("list", { name: "Flags da mensagem" }));
    expect(marks.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "★Importante",
      "◆Decisão",
    ]);
    expect(within(picker).getByRole("button", { name: /Importante/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("Given a flagged message, When the flag is toggled off, Then the server is called and the mark goes away", async () => {
    const chat = createFakeChat({ messages: [message({ ...answer, flags: ["track"] }), asked] });
    await open(chat);
    expect(within(rowOf("m1")).getByText("Acompanhar")).toBeInTheDocument();

    const picker = await openPicker("m1");
    fireEvent.click(within(picker).getByRole("button", { name: /Acompanhar/ }));

    await waitFor(() => expect(chat.flagCalls).toEqual([{ id: "m1", flag: "track", on: false }]));
    await waitFor(() => expect(within(rowOf("m1")).queryByText("Acompanhar")).toBeNull());
  });

  it("Given a message of the owner, Then its menu also offers the flags", async () => {
    await open();
    expect(await openPicker("m2")).toBeInTheDocument();
  });

  it("Given the server refuses, When a flag is picked, Then the owner is told and the message stays as it was", async () => {
    const chat = createFakeChat({ messages: [answer, asked] });
    chat.flagFail = true;
    await open(chat);

    const picker = await openPicker("m1");
    fireEvent.click(within(picker).getByRole("button", { name: /Importante/ }));

    expect(await screen.findByText("Não foi possível mudar a flag. Tente de novo.")).toBeInTheDocument();
    expect(within(rowOf("m1")).queryByRole("list", { name: "Flags da mensagem" })).toBeNull();
  });

  it("Given another tab flags a message, Then the event shows the flags here", async () => {
    const page = await open();
    page.push(event(7, { type: "message.flagged", messageId: "m3", flags: ["follow_up", "resolved"] }));
    expect(await within(rowOf("m3")).findByText("Fazer depois")).toBeInTheDocument();
    expect(within(rowOf("m3")).getByText("Resolvido")).toBeInTheDocument();
  });
});

describe("the flag filter", () => {
  const flagged = [
    message({ ...answer, flags: ["decision"] }),
    asked,
    message({ ...later, flags: ["decision", "resolved"] }),
  ];

  it("Given flagged messages, When a flag is chosen, Then only the messages with it are listed, newest first", async () => {
    const chat = createFakeChat({ messages: flagged });
    const page = await open(chat);
    const dialog = await openFilter(page);
    expect(within(dialog).getByText(/Escolha uma flag/)).toBeInTheDocument();

    await page.user.click(within(dialog).getByRole("button", { name: /Decisão/ }));

    const list = await within(dialog).findByRole("list", { name: "Mensagens com a flag" });
    const hits = within(list).getAllByRole("button");
    expect(hits).toHaveLength(2);
    expect(hits[0]?.textContent).toContain("Prazo de entrega");
    expect(hits[1]?.textContent).toContain("A bancada fica");
    expect(within(dialog).getByText("2 mensagens com a flag Decisão")).toBeInTheDocument();
    expect(chat.flaggedQueries).toEqual(["decision"]);
  });

  it("Given a flag nobody carries, Then the window says there is none", async () => {
    const page = await open(createFakeChat({ messages: flagged }));
    const dialog = await openFilter(page);
    await page.user.click(within(dialog).getByRole("button", { name: /Acompanhar/ }));
    expect(
      (await within(dialog).findAllByText("Nenhuma mensagem com a flag Acompanhar.")).length,
    ).toBeGreaterThan(0);
  });

  it("Given a filter, When it is cleared, Then the list goes away and the hint is back", async () => {
    const page = await open(createFakeChat({ messages: flagged }));
    const dialog = await openFilter(page);
    await page.user.click(within(dialog).getByRole("button", { name: /Decisão/ }));
    await within(dialog).findByRole("list", { name: "Mensagens com a flag" });

    await page.user.click(within(dialog).getByRole("button", { name: "Limpar filtro" }));

    expect(within(dialog).queryByRole("list", { name: "Mensagens com a flag" })).toBeNull();
    expect(within(dialog).getByText(/Escolha uma flag/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Limpar filtro" })).toBeDisabled();
  });

  it("Given a filtered message, When it is tapped, Then the window closes and the list goes to the message", async () => {
    const chat = createFakeChat({ messages: flagged });
    const page = await open(chat);
    const dialog = await openFilter(page);
    await page.user.click(within(dialog).getByRole("button", { name: /Resolvido/ }));
    const list = await within(dialog).findByRole("list", { name: "Mensagens com a flag" });

    await page.user.click(within(list).getAllByRole("button")[0] as HTMLElement);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filtrar por flag" })).toBeNull());
    await waitFor(() => expect(rowOf("m3")).toHaveAttribute("data-highlight", "true"));
  });

  it("Given the server fails, When a flag is chosen, Then the window says it could not filter", async () => {
    const chat = createFakeChat({ messages: flagged });
    chat.flagFail = true;
    const page = await open(chat);
    const dialog = await openFilter(page);
    await page.user.click(within(dialog).getByRole("button", { name: /Decisão/ }));
    expect(
      await within(dialog).findByText("Não foi possível filtrar agora. Tente de novo."),
    ).toBeInTheDocument();
  });
});
