import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, makeEvent, minutesAgo } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

function pendingEvent(id: string, subjectId: string | null, title: string, extra = {}) {
  return makeEvent({
    id,
    subjectId,
    summary: `Resumo de ${title}`,
    pending: { title, status: "open", openedAt: minutesAgo(30), doneAt: null, doneBy: null },
    ...extra,
  });
}

const EVENTS = [
  pendingEvent("e-counter", "s-kitchen", "Escolher a bancada"),
  pendingEvent("e-budget", "s-kitchen", "Aprovar o orçamento do marceneiro"),
  pendingEvent("e-flight", "s-trip", "Reservar o voo de ida"),
  pendingEvent("e-loose", null, "Ligar para o síndico"),
];

function routes(onAsk?: (body: unknown) => void, answer?: () => ReturnType<typeof json>) {
  const table = baseRoutes();
  table["GET /api/events"] = ({ url }) => {
    const scope = url.searchParams.get("subjectId");
    const open = url.searchParams.get("filter") === "pending_open";
    const listed = EVENTS.filter(
      (event) => scope === null || (scope === "none" ? event.subjectId === null : event.subjectId === scope),
    );
    return json({ events: open ? listed : [] });
  };
  table["POST /api/assistant/messages"] = ({ body }) => {
    onAsk?.(body);
    return (
      answer?.() ??
      json({
        outgoing: {
          id: "o1",
          subjectId: "s-kitchen",
          text: "x",
          status: "accepted",
          reason: null,
          runId: null,
          pendingRefs: [],
          createdAt: minutesAgo(0),
        },
        event: {},
      })
    );
  };
  return table;
}

const FIELD = /Mensagem ao assistente/;

describe("referencing a pending item with the button", () => {
  it("Given a subject is open, When the owner opens the picker, Then only that subject's open pending items are offered", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Pendência" }));

    const list = await screen.findByRole("listbox", { name: "Pendências abertas" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Escolher a bancada", "Aprovar o orçamento do marceneiro"]);
    expect(screen.getByRole("combobox", { name: "Buscar pendência aberta" })).toHaveFocus();
  });

  it("Given the picker is open, When the owner chooses one, Then it becomes a chip, is announced, and goes with the message", async () => {
    let asked: unknown;
    const { user } = renderApp(createFakeFetch(routes((body) => (asked = body))), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Pendência" }));
    await user.click(await screen.findByRole("option", { name: "Escolher a bancada" }));

    const chips = screen.getByRole("list", { name: "Pendências referenciadas" });
    expect(within(chips).getByText("Escolher a bancada")).toBeInTheDocument();
    expect(await screen.findByText("Pendência adicionada: Escolher a bancada")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pendência" })).toHaveFocus();

    await user.type(screen.getByRole("textbox", { name: FIELD }), "Decida isto");
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    await screen.findByText("Enviada. O assistente recebeu o pedido.");
    expect(asked).toEqual({
      text: "Decida isto",
      subjectId: "s-kitchen",
      pendingRefs: [{ eventId: "e-counter" }],
    });
    expect(screen.queryByRole("list", { name: "Pendências referenciadas" })).toBeNull();
  });

  it("Given a chosen item, When the picker opens again, Then it is not offered twice", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("button", { name: "Pendência" }));
    await user.click(await screen.findByRole("option", { name: "Escolher a bancada" }));

    await user.click(screen.getByRole("button", { name: "Pendência" }));

    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option")).toHaveLength(1);
  });

  it("Given a chip, When the owner removes it, Then it goes away and the removal is announced", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("button", { name: "Pendência" }));
    await user.click(await screen.findByRole("option", { name: "Escolher a bancada" }));

    await user.click(screen.getByRole("button", { name: "Remover pendência: Escolher a bancada" }));

    expect(screen.queryByRole("list", { name: "Pendências referenciadas" })).toBeNull();
    expect(await screen.findByText("Pendência removida: Escolher a bancada")).toBeInTheDocument();
  });

  it("Given the picker is open, When the owner types in the search, Then the list is filtered by that text, ignoring case and accents", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("button", { name: "Pendência" }));

    await user.type(await screen.findByRole("combobox"), "ORCAMENTO");

    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Aprovar o orçamento do marceneiro"]);
  });

  it("Given a search with no match, When the owner types it, Then the list says so", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("button", { name: "Pendência" }));

    await user.type(await screen.findByRole("combobox"), "zzz");

    expect(screen.getByText("Nenhuma pendência combina com o que foi digitado.")).toBeInTheDocument();
  });

  it("Given only the keyboard, When the owner uses Down, Enter and Escape in the picker, Then it picks and closes", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const button = await screen.findByRole("button", { name: "Pendência" });
    button.focus();

    await user.keyboard("{Enter}");
    const search = await screen.findByRole("combobox");
    await waitFor(() => expect(search).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    expect(search).toHaveAttribute("aria-activedescendant", expect.stringContaining("option-1"));
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");

    expect(
      screen.getByText("Aprovar o orçamento do marceneiro", { selector: ".pending-chip-title" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Pendência" }));
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Pendência" })).toHaveFocus();
  });

  it("Given no subject, When the picker opens, Then the pending items of every subject are offered under their subject", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/");

    await user.click(await screen.findByRole("button", { name: "Pendência" }));

    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "Escolher a bancadaReforma da cozinha",
      "Aprovar o orçamento do marceneiroReforma da cozinha",
      "Reservar o voo de idaViagem de fim de ano",
      "Ligar para o síndicoSem assunto",
    ]);
    expect(screen.getAllByText("Viagem de fim de ano").length).toBeGreaterThan(0);
  });

  it("Given five chips, When the owner tries for a sixth, Then the button is off and the limit is said", async () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      pendingEvent(`e-${i}`, "s-kitchen", `Pendência número ${i}`),
    );
    const table = routes();
    table["GET /api/events"] = () => json({ events: many });
    const { user } = renderApp(createFakeFetch(table), "#/assunto/s-kitchen");

    for (let i = 0; i < 5; i += 1) {
      await user.click(await screen.findByRole("button", { name: "Pendência" }));
      const list = await screen.findByRole("listbox");
      await user.click(within(list).getAllByRole("option")[0] as HTMLElement);
    }

    expect(screen.getByRole("button", { name: "Pendência" })).toBeDisabled();
    expect(screen.getByText("No máximo 5 pendências por mensagem.")).toBeInTheDocument();
  });
});

describe("referencing a pending item by typing #", () => {
  it("Given the owner types #, When the word starts, Then the list opens on the text field with the subject's items", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "Decida #");

    const list = await screen.findByRole("listbox", { name: "Pendências abertas" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    expect(field).toHaveAttribute("aria-controls", list.id);
    expect(field).toHaveAttribute("aria-autocomplete", "list");
    expect(field).toHaveAttribute("aria-activedescendant", expect.stringContaining("option-0"));
  });

  it("Given text after the #, When typed, Then the list filters by it", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "#banc");

    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Escolher a bancada"]);
  });

  it("Given the list is open, When the owner presses Down and Enter, Then the item becomes a chip and the #word leaves the text", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "Decida #or");
    await screen.findByRole("listbox");
    await user.keyboard("{Enter}");

    expect(
      screen.getByText("Aprovar o orçamento do marceneiro", { selector: ".pending-chip-title" }),
    ).toBeInTheDocument();
    expect(field).toHaveValue("Decida ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field).toHaveFocus();
  });

  it("Given the list is open, When the owner presses Escape, Then the list closes and the text stays", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "Veja #ban");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field).toHaveValue("Veja #ban");
    expect(screen.queryByRole("list", { name: "Pendências referenciadas" })).toBeNull();
  });

  it("Given a # in the middle of a word, When typed, Then no list opens", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "item#1");

    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Given the list is closed, When the owner presses Enter with Ctrl, Then the message is sent as before", async () => {
    let asked: unknown;
    const { user } = renderApp(createFakeFetch(routes((body) => (asked = body))), "#/assunto/s-kitchen");
    const field = await screen.findByRole("textbox", { name: FIELD });

    await user.type(field, "Oi{Control>}{Enter}{/Control}");

    await screen.findByText("Enviada. O assistente recebeu o pedido.");
    expect(asked).toEqual({ text: "Oi", subjectId: "s-kitchen" });
  });
});

describe("sending with references", () => {
  it("Given a chip from another subject and the link to the open subject is off, When the link is turned on, Then that chip is removed and said", async () => {
    const { user } = renderApp(createFakeFetch(routes()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("checkbox", { name: "Ligar ao assunto aberto" }));
    await user.click(screen.getByRole("button", { name: "Pendência" }));
    await user.click(await screen.findByRole("option", { name: /Reservar o voo de ida/ }));
    expect(screen.getByRole("list", { name: "Pendências referenciadas" })).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: "Ligar ao assunto aberto" }));

    expect(screen.queryByRole("list", { name: "Pendências referenciadas" })).toBeNull();
    expect(await screen.findByText("Uma pendência de outro assunto foi removida.")).toBeInTheDocument();
  });

  it("Given the server says an item is no longer open, When the owner sends, Then the message is explained and the chips and text stay", async () => {
    const { user } = renderApp(
      createFakeFetch(
        routes(undefined, () => json({ error: { code: "invalid_input", message: "not open" } }, 400)),
      ),
      "#/assunto/s-kitchen",
    );
    await user.click(await screen.findByRole("button", { name: "Pendência" }));
    await user.click(await screen.findByRole("option", { name: "Escolher a bancada" }));
    await user.type(screen.getByRole("textbox", { name: FIELD }), "Decida");

    await user.click(screen.getByRole("button", { name: "Enviar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Uma das pendências não está mais aberta");
    expect(screen.getByRole("textbox", { name: FIELD })).toHaveValue("Decida");
    expect(screen.getByRole("list", { name: "Pendências referenciadas" })).toBeInTheDocument();
  });

  it("Given a message without references, When sent, Then the request has no pendingRefs", async () => {
    let asked: unknown;
    const { user } = renderApp(createFakeFetch(routes((body) => (asked = body))), "#/assunto/s-kitchen");

    await user.type(await screen.findByRole("textbox", { name: FIELD }), "Só texto");
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    await screen.findByText("Enviada. O assistente recebeu o pedido.");
    expect(asked).toEqual({ text: "Só texto", subjectId: "s-kitchen" });
  });
});

describe("the link shown on the pending item", () => {
  it("Given a pending item linked to messages, When the subject opens, Then the pending list and the timeline say so", async () => {
    const linked = pendingEvent("e-counter", "s-kitchen", "Escolher a bancada", {});
    const withLink = {
      ...linked,
      pending: { ...(linked.pending as NonNullable<typeof linked.pending>), linkedOutgoingIds: ["o1", "o2"] },
    };
    const table = baseRoutes();
    table["GET /api/events"] = () => json({ events: [withLink] });

    renderApp(createFakeFetch(table), "#/assunto/s-kitchen");

    await waitFor(() => expect(screen.getAllByText(/Ligada a 2 mensagens suas/)).toHaveLength(2));
  });

  it("Given a pending item with no link, When the subject opens, Then nothing about a link shows", async () => {
    const table = baseRoutes();
    table["GET /api/events"] = () =>
      json({ events: [pendingEvent("e-counter", "s-kitchen", "Escolher a bancada")] });

    renderApp(createFakeFetch(table), "#/assunto/s-kitchen");

    await screen.findAllByText("Escolher a bancada");
    expect(screen.queryByText(/Ligada a/)).toBeNull();
  });
});
