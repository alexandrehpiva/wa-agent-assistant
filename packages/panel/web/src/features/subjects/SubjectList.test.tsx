import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, makeEvent } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

describe("subject list", () => {
  it("Given three open subjects, When the panel opens, Then they are listed by last activity, newest first", async () => {
    renderApp(createFakeFetch(baseRoutes()));

    const list = await screen.findByRole("navigation", { name: "Assuntos" });
    await within(list).findByText("Reforma da cozinha");
    const titles = within(list)
      .getAllByRole("link")
      .map((link) => link.querySelector(".subject-title")?.textContent);

    expect(titles).toEqual([
      "Sem assunto",
      "Reforma da cozinha",
      "Viagem de fim de ano",
      "Contrato do apartamento",
    ]);
  });

  it("Given a subject with open pending items and sessions, When listed, Then count, status and session chip show", async () => {
    renderApp(createFakeFetch(baseRoutes()));

    const row = (await screen.findByText("Reforma da cozinha")).closest("a");
    if (!row) throw new Error("row not found");

    expect(within(row).getByRole("img", { name: "2 pendências abertas" })).toBeInTheDocument();
    expect(within(row).getByText("Orçamento do marceneiro em análise.")).toBeInTheDocument();
    expect(within(row).getByText("Orçamento")).toBeInTheDocument();
    expect(within(row).getByText("a1b2c3d4")).toBeInTheDocument();
  });

  it("Given events without a subject, When listed, Then the Sem assunto entry shows how many", async () => {
    const routes = baseRoutes();
    routes["GET /api/events"] = ({ url }) =>
      json({
        events:
          url.searchParams.get("subjectId") === "none"
            ? [
                makeEvent({ id: "e1", summary: "Mensagem solta", subjectId: null }),
                makeEvent({ id: "e2", summary: "Outra", subjectId: null }),
              ]
            : [],
      });
    renderApp(createFakeFetch(routes));

    expect(await screen.findByRole("img", { name: "2 mensagens sem assunto" })).toBeInTheDocument();
  });

  it("Given the closed filter, When the owner picks Encerrados, Then closed subjects are requested and the empty state shows", async () => {
    const fake = createFakeFetch(baseRoutes());
    const { user } = renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    await user.click(screen.getByRole("button", { name: "Encerrados" }));

    expect(await screen.findByText("Nenhum assunto encerrado.")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        fake.calls.some(
          (c) => c.url.pathname === "/api/subjects" && c.url.searchParams.get("state") === "closed",
        ),
      ).toBe(true),
    );
  });
});
