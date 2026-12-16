import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, kitchen, makeEvent, minutesAgo } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

const openPending = makeEvent({
  id: "e-quote",
  summary: "Marceneiro enviou o orçamento.",
  at: minutesAgo(20),
  kind: "session_report",
  sessions: [{ code: "a1b2c3d4", name: "Orçamento" }],
  pending: {
    title: "Aprovar o orçamento",
    status: "open",
    openedAt: minutesAgo(20),
    doneAt: null,
    doneBy: null,
  },
});
const olderPending = makeEvent({
  id: "e-tiles",
  summary: "Escolher o revestimento.",
  at: minutesAgo(200),
  pending: {
    title: "Escolher o revestimento",
    status: "open",
    openedAt: minutesAgo(200),
    doneAt: null,
    doneBy: null,
  },
});
const plain = makeEvent({
  id: "e-note",
  summary: "Visita agendada para sexta.",
  at: minutesAgo(60),
  kind: "note",
});

/** Server state for the kitchen subject that reacts to resolve and reopen. */
function kitchenRoutes() {
  let events = [openPending, plain, olderPending];
  const routes = baseRoutes();
  routes["GET /api/events"] = ({ url }) => {
    const filter = url.searchParams.get("filter");
    const wanted = filter === "pending_open" ? "open" : filter === "pending_done" ? "done" : null;
    const scoped = events.filter((e) => e.subjectId === url.searchParams.get("subjectId"));
    return json({ events: wanted ? scoped.filter((e) => e.pending?.status === wanted) : scoped });
  };
  const change = (id: string, status: "open" | "done") => {
    const found = events.find((e) => e.id === id);
    if (!found?.pending) throw new Error("unknown event");
    const updated = {
      ...found,
      pending: {
        ...found.pending,
        status,
        doneAt: status === "done" ? Date.now() : null,
        doneBy: status === "done" ? ("owner" as const) : null,
      },
    };
    events = events.map((e) => (e.id === id ? updated : e));
    return json({ event: updated });
  };
  routes["POST /api/events/e-quote/resolve"] = () => change("e-quote", "done");
  routes["POST /api/events/e-quote/reopen"] = () => change("e-quote", "open");
  return routes;
}

describe("subject panel", () => {
  it("Given a subject, When opened, Then open pending items come first, newest first, and the timeline is newest first", async () => {
    renderApp(createFakeFetch(kitchenRoutes()), "#/assunto/s-kitchen");

    const pendingList = await screen.findByRole("list", { name: "Pendências" });
    const pendingTitles = Array.from(pendingList.querySelectorAll(":scope > li")).map(
      (li) => li.querySelector(".pending-title")?.textContent,
    );
    expect(pendingTitles).toEqual(["Aprovar o orçamento", "Escolher o revestimento"]);

    const timeline = await screen.findByRole("list", { name: "O que aconteceu" });
    const summaries = Array.from(timeline.querySelectorAll(":scope > li")).map(
      (li) => li.querySelector(".event-summary")?.textContent,
    );
    expect(summaries).toEqual([
      "Marceneiro enviou o orçamento.",
      "Visita agendada para sexta.",
      "Escolher o revestimento.",
    ]);
  });

  it("Given a subject with sessions, When opened, Then its sessions show in the header", async () => {
    renderApp(createFakeFetch(kitchenRoutes()), "#/assunto/s-kitchen");

    expect(await screen.findByRole("heading", { name: kitchen.title })).toBeInTheDocument();
    const sessions = await screen.findAllByRole("list", { name: "Sessões" });
    expect(within(sessions[0] as HTMLElement).getByText("a1b2c3d4")).toBeInTheDocument();
  });

  it("Given an open pending item, When the owner marks it done and confirms, Then it leaves the list and shows under Mostrar concluídas, where it can be reopened", async () => {
    const { user } = renderApp(createFakeFetch(kitchenRoutes()), "#/assunto/s-kitchen");
    await screen.findByText("Aprovar o orçamento");

    await user.click(screen.getByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }));
    const confirmation = await screen.findByRole("dialog", { name: "Marcar como feita?" });
    await user.click(within(confirmation).getByRole("button", { name: "Marcar como feita" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }),
      ).not.toBeInTheDocument(),
    );
    expect(await screen.findByText("Pendência marcada como feita.")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Mostrar concluídas" }));
    const reopen = await screen.findByRole("button", { name: "Reabrir: Aprovar o orçamento" });

    await user.click(reopen);

    expect(
      await screen.findByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reabrir: Aprovar o orçamento" })).not.toBeInTheDocument(),
    );
  });

  it("Given the confirmation is open, When the owner cancels, Then nothing is sent and the item stays open", async () => {
    const fake = createFakeFetch(kitchenRoutes());
    const { user } = renderApp(fake, "#/assunto/s-kitchen");
    await screen.findByText("Aprovar o orçamento");

    await user.click(screen.getByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }));
    await user.click(await screen.findByRole("button", { name: "Cancelar" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fake.count("POST /api/events/e-quote/resolve")).toBe(0);
    expect(
      screen.getByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }),
    ).toBeInTheDocument();
  });

  it("Given the server refuses the resolution, When the owner marks it done, Then the item comes back with an error message", async () => {
    const routes = kitchenRoutes();
    routes["POST /api/events/e-quote/resolve"] = () =>
      json({ error: { code: "internal", message: "falha" } }, 500);
    const { user } = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    await screen.findByText("Aprovar o orçamento");

    await user.click(screen.getByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }));
    const confirmation = await screen.findByRole("dialog", { name: "Marcar como feita?" });
    await user.click(within(confirmation).getByRole("button", { name: "Marcar como feita" }));

    expect(
      await screen.findByText("Não foi possível resolver. A pendência voltou para a lista."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Marcar como feita: Aprovar o orçamento" }),
    ).toBeInTheDocument();
  });

  it("Given an event from WhatsApp, When the owner asks to see the message, Then the text shows as plain text even with markup in it", async () => {
    const routes = kitchenRoutes();
    routes["GET /api/events/e-note/message"] = () =>
      json({
        messages: [
          { messageId: "m0", at: minutesAgo(61), kind: "text", text: "Mensagem anterior", focus: false },
          {
            messageId: "m1",
            at: minutesAgo(60),
            kind: "text",
            text: "<script>window.hacked = true</script> <b>oi</b>",
            focus: true,
          },
          { messageId: "m2", at: minutesAgo(59), kind: "image", text: null, focus: false },
        ],
      });
    const { user, container } = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    const item = (await screen.findByText("Visita agendada para sexta.")).closest("li");
    if (!item) throw new Error("event not found");

    await user.click(within(item).getByRole("button", { name: "Ver mensagem" }));

    expect(
      await within(item).findByText("<script>window.hacked = true</script> <b>oi</b>"),
    ).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(item.querySelector("b")).toBeNull();
    expect(within(item).getByText("Mensagem do evento")).toBeInTheDocument();
  });

  it("Given the original message of an event, When it opens, Then the neighbours stay folded until the owner asks, and then they show dimmed and labeled", async () => {
    const routes = kitchenRoutes();
    routes["GET /api/events/e-note/message"] = () =>
      json({
        messages: [
          { messageId: "m0", at: minutesAgo(61), kind: "text", text: "Mensagem anterior", focus: false },
          { messageId: "m1", at: minutesAgo(60), kind: "text", text: "Mensagem do assunto", focus: true },
          { messageId: "m2", at: minutesAgo(59), kind: "image", text: null, focus: false },
        ],
      });
    const { user } = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    const item = (await screen.findByText("Visita agendada para sexta.")).closest("li");
    if (!item) throw new Error("event not found");

    await user.click(within(item).getByRole("button", { name: "Ver mensagem" }));

    expect(await within(item).findByText("Mensagem do assunto")).toBeInTheDocument();
    expect(within(item).getByText("Mensagem do evento")).toBeInTheDocument();
    expect(within(item).queryByText("Mensagem anterior")).not.toBeInTheDocument();
    const toggle = within(item).getByRole("button", { name: "Ver mensagens vizinhas" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Ocultar mensagens vizinhas");
    expect(
      within(item).getByText("Mensagens vizinhas no WhatsApp, podem ser de outros assuntos"),
    ).toBeInTheDocument();
    expect(within(item).getByText("Mensagem anterior").closest("li")).toHaveAttribute("data-focus", "false");
    expect(
      within(item).getByText("Mensagem sem texto (por exemplo, uma imagem ou um áudio)."),
    ).toBeInTheDocument();
    expect(within(item).getByText("Mensagem do assunto").closest("li")).toHaveAttribute("data-focus", "true");

    await user.click(toggle);

    expect(within(item).queryByText("Mensagem anterior")).not.toBeInTheDocument();
  });

  it("Given an event, When the owner moves it to another subject, Then the move is sent to the server", async () => {
    const routes = kitchenRoutes();
    routes["PATCH /api/events/e-note"] = ({ body }) =>
      json({ event: { ...plain, subjectId: (body as { subjectId: string }).subjectId } });
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");
    const item = (await screen.findByText("Visita agendada para sexta.")).closest("li");
    if (!item) throw new Error("event not found");
    await within(item).findByRole("option", { name: "Viagem de fim de ano" });

    await user.selectOptions(within(item).getByRole("combobox"), "Viagem de fim de ano");

    await waitFor(() =>
      expect(fake.calls.find((c) => c.method === "PATCH")?.body).toEqual({ subjectId: "s-trip" }),
    );
  });

  it("Given more events than one page, When the owner asks for more, Then older events load before the oldest one", async () => {
    const page = Array.from({ length: 30 }, (_, i) =>
      makeEvent({ id: `p${i}`, summary: `Evento ${i}`, at: minutesAgo(10 + i) }),
    );
    const older = [makeEvent({ id: "old", summary: "Evento antigo", at: minutesAgo(5000) })];
    const routes = baseRoutes();
    routes["GET /api/events"] = ({ url }) => {
      if (url.searchParams.get("filter") !== "all") return json({ events: [] });
      return json({ events: url.searchParams.has("before") ? older : page });
    };
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Carregar mais" }));

    expect(await screen.findByText("Evento antigo")).toBeInTheDocument();
    const request = fake.calls.find((c) => c.url.searchParams.has("before"));
    expect(request?.url.searchParams.get("before")).toBe(String(page[29]?.at));
    expect(request?.url.searchParams.get("beforeId")).toBe("p29");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument(),
    );
  });

  it("Given the server repeats an already loaded event in the next page, When more is loaded, Then it is not shown twice", async () => {
    const page = Array.from({ length: 30 }, (_, i) =>
      makeEvent({ id: `p${i}`, summary: `Evento ${i}`, at: minutesAgo(10 + i) }),
    );
    const repeated = page[29] as (typeof page)[number];
    const older = [repeated, makeEvent({ id: "old", summary: "Evento antigo", at: minutesAgo(5000) })];
    const routes = baseRoutes();
    routes["GET /api/events"] = ({ url }) => {
      if (url.searchParams.get("filter") !== "all") return json({ events: [] });
      return json({ events: url.searchParams.has("before") ? older : page });
    };
    const { user } = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Carregar mais" }));

    expect(await screen.findByText("Evento antigo")).toBeInTheDocument();
    expect(screen.getAllByText("Evento 29")).toHaveLength(1);
  });

  it("Given an open subject, When the owner renames and closes it, Then both changes are sent", async () => {
    const routes = kitchenRoutes();
    routes["PATCH /api/subjects/s-kitchen"] = () => json({ subject: kitchen });
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Renomear" }));
    const field = screen.getByRole("textbox", { name: "Novo nome do assunto" });
    await user.clear(field);
    await user.type(field, "Cozinha nova{Enter}");
    await user.click(await screen.findByRole("button", { name: "Encerrar assunto" }));

    await waitFor(() => {
      const bodies = fake.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
      expect(bodies).toEqual([{ title: "Cozinha nova" }, { state: "closed" }]);
    });
  });
});
