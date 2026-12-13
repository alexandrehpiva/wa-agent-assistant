import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DutyWeek } from "../../api/types.js";
import { createFakeFetch, json } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

// Monday 2026-12-07 00:00 UTC and the Monday before.
const THIS_WEEK = Date.UTC(2026, 11, 7);
const LAST_WEEK = THIS_WEEK - 7 * 24 * 3_600_000;

const week = (overrides: Partial<DutyWeek> & Pick<DutyWeek, "weekStart">): DutyWeek => ({
  turns: 0,
  turnsWithPanelWrite: 0,
  turnsWithChange: 0,
  classifierCorrections: 0,
  correctionRate: null,
  ...overrides,
});

function routesWith(weeks: DutyWeek[]) {
  const routes = baseRoutes();
  routes["GET /api/health/duty"] = () => json({ weeks });
  return routes;
}

describe("health screen: duty of the assistant", () => {
  it("Given a week of use, When the owner opens the health screen, Then the two numbers and the rate show per week in Portuguese", async () => {
    const routes = routesWith([
      week({
        weekStart: THIS_WEEK,
        turns: 20,
        turnsWithPanelWrite: 7,
        turnsWithChange: 9,
        classifierCorrections: 3,
        correctionRate: 2 / 9,
      }),
      week({
        weekStart: LAST_WEEK,
        turns: 10,
        turnsWithPanelWrite: 4,
        turnsWithChange: 4,
        correctionRate: 0,
      }),
    ]);
    renderApp(createFakeFetch(routes), "#/saude");

    const current = await screen.findByRole("article", { name: "Semana de 07 de dez." });
    expect(within(current).getByText("Turnos com registro no painel").nextElementSibling).toHaveTextContent(
      "7",
    );
    expect(within(current).getByText("Correções do organizador").nextElementSibling).toHaveTextContent("3");
    expect(within(current).getByText("Taxa de correção").nextElementSibling).toHaveTextContent(
      "22% · Acima da meta",
    );
    const previous = screen.getByRole("article", { name: "Semana de 30 de nov." });
    expect(within(previous).getByText("Taxa de correção").nextElementSibling).toHaveTextContent(
      "0% · Dentro da meta",
    );
    expect(screen.getByText(/Meta indicativa: correções em menos de 10%/)).toBeInTheDocument();
  });

  it("Given a week with no turns or changes, When the screen shows it, Then it says so instead of a rate", async () => {
    renderApp(createFakeFetch(routesWith([week({ weekStart: THIS_WEEK })])), "#/saude");

    const current = await screen.findByRole("article", { name: "Semana de 07 de dez." });
    expect(within(current).getByText("Sem turnos do assistente nesta semana.")).toBeInTheDocument();
    expect(within(current).getByText("Sem mudanças para medir")).toBeInTheDocument();
  });

  it("Given the measurement cannot be loaded, When the screen opens, Then an error shows and the rest of the panel stays usable", async () => {
    const routes = baseRoutes();
    routes["GET /api/health/duty"] = () => json({ error: { code: "internal", message: "x" } }, 500);
    renderApp(createFakeFetch(routes), "#/saude");

    expect(await screen.findByText("Não foi possível carregar a medição.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Saúde" })).toBeInTheDocument();
  });

  it("Given the screen shows four weeks, When the owner asks for more, Then twelve weeks are requested", async () => {
    const fake = createFakeFetch(routesWith([week({ weekStart: THIS_WEEK })]));
    const { user } = renderApp(fake, "#/saude");
    await screen.findByRole("article", { name: "Semana de 07 de dez." });

    await user.click(screen.getByRole("button", { name: "Ver 12 semanas" }));

    await screen.findByRole("button", { name: "Ver só 4 semanas" });
    expect(fake.calls.filter((c) => c.url.pathname === "/api/health/duty").map((c) => c.url.search)).toEqual([
      "?weeks=4",
      "?weeks=12",
    ]);
  });

  it("Given the panel home, When the owner looks at the top bar, Then a Saúde link opens the screen", async () => {
    const { user } = renderApp(createFakeFetch(routesWith([week({ weekStart: THIS_WEEK })])));

    await user.click(await screen.findByRole("link", { name: "Saúde" }));

    expect(
      await screen.findByRole("heading", { name: "Como o assistente cuida do painel" }),
    ).toBeInTheDocument();
  });
});
