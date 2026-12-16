import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, makeEvent, minutesAgo } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

type DoneBy = "classifier" | "owner";

function doneEvent(id: string, title: string, doneBy: DoneBy) {
  return makeEvent({
    id,
    summary: `Resumo de ${title}`,
    at: minutesAgo(90),
    pending: { title, status: "done", openedAt: minutesAgo(90), doneAt: minutesAgo(10), doneBy },
  });
}

function routesWithDoneItems() {
  let events = [
    doneEvent("e-auto", "Escolher a bancada", "classifier"),
    doneEvent("e-owner", "Aprovar o orçamento", "owner"),
  ];
  const routes = baseRoutes();
  routes["GET /api/events"] = ({ url }) => {
    const filter = url.searchParams.get("filter");
    const wanted = filter === "pending_open" ? "open" : filter === "pending_done" ? "done" : null;
    const scoped = events.filter((e) => e.subjectId === url.searchParams.get("subjectId"));
    return json({ events: wanted ? scoped.filter((e) => e.pending?.status === wanted) : scoped });
  };
  routes["POST /api/events/e-auto/reopen"] = () => {
    const found = events.find((e) => e.id === "e-auto");
    if (!found?.pending) throw new Error("unknown event");
    const updated = {
      ...found,
      pending: { ...found.pending, status: "open" as const, doneAt: null, doneBy: null },
    };
    events = events.map((e) => (e.id === "e-auto" ? updated : e));
    return json({ event: updated });
  };
  return routes;
}

describe("done pending items by origin (AC-15)", () => {
  it("Given an item the classifier closed and one the owner closed, When the done list is shown, Then the first says it was resolved automatically and the second says by you", async () => {
    const { user } = renderApp(createFakeFetch(routesWithDoneItems()), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("checkbox", { name: "Mostrar concluídas" }));

    const auto = (await screen.findByText("Escolher a bancada")).closest("li") as HTMLElement;
    const byOwner = (await screen.findByText("Aprovar o orçamento")).closest("li") as HTMLElement;
    expect(within(auto).getByText(/^Resolvida automaticamente /)).toBeInTheDocument();
    expect(within(byOwner).getByText(/^Concluída .* \(por você\)$/)).toBeInTheDocument();
    expect(within(auto).getByRole("button", { name: "Reabrir: Escolher a bancada" })).toBeInTheDocument();
  });

  it("Given an item resolved automatically, When the owner reopens it, Then it goes back to the open list", async () => {
    const { user } = renderApp(createFakeFetch(routesWithDoneItems()), "#/assunto/s-kitchen");
    await user.click(await screen.findByRole("checkbox", { name: "Mostrar concluídas" }));

    await user.click(await screen.findByRole("button", { name: "Reabrir: Escolher a bancada" }));

    expect(
      await screen.findByRole("button", { name: "Marcar como feita: Escolher a bancada" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reabrir: Escolher a bancada" })).not.toBeInTheDocument(),
    );
  });
});
