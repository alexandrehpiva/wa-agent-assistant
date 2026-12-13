import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas, home, oldFolder } from "./fixtures.js";

const rowOf = (title: string) => {
  const row = screen.getByText(title).closest("a");
  if (!row) throw new Error(`row of ${title} not found`);
  return row;
};

describe("subjects grouped by folder", () => {
  it("Given folders and subjects, When the panel opens, Then each folder shows its count and the loose subjects come under Fora de pasta", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    renderApp(createFakeFetch(server.routes));

    expect(await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Casa, 0 assuntos" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fora de pasta, 3 assuntos" })).toBeInTheDocument();
    expect(screen.getByText("Chamados de produção")).toBeInTheDocument();
    expect(screen.getByText("Nenhum assunto nesta pasta.")).toBeInTheDocument();
  });

  it("Given no folder at all, When the panel opens, Then the list is flat with no folder heading", async () => {
    const server = organizationServer({ subjects: allSubjects.slice(2) });
    renderApp(createFakeFetch(server.routes));

    await screen.findByText("Reforma da cozinha");

    expect(screen.queryByRole("button", { name: /Fora de pasta/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument();
  });

  it("Given an open folder, When the owner collapses it, Then its subjects hide, the others stay, and it stays collapsed after a reload of the screen (AC-O-48)", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const first = renderApp(createFakeFetch(server.routes));
    const toggle = await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    await first.user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Chamados de produção")).not.toBeInTheDocument();
    expect(screen.getByText("Reforma da cozinha")).toBeInTheDocument();

    first.unmount();
    renderApp(createFakeFetch(server.routes));
    const again = await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });
    expect(again).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Chamados de produção")).not.toBeInTheDocument();
  });

  it("Given a collapsed folder, When the owner uses the keyboard, Then Enter expands it again", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const { user } = renderApp(createFakeFetch(server.routes));
    const toggle = await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });
    toggle.focus();

    await user.keyboard("{Enter}");
    expect(screen.queryByText("Chamados de produção")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");

    expect(await screen.findByText("Chamados de produção")).toBeInTheDocument();
  });

  it("Given an archived folder, When the panel opens, Then it is hidden until the owner asks to show archived folders", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, oldFolder] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });
    expect(screen.queryByText("Projeto Antigo")).not.toBeInTheDocument();
    expect(fake.calls.some((c) => c.url.searchParams.get("state") === "archived")).toBe(false);

    await user.click(screen.getByRole("checkbox", { name: "Mostrar pastas arquivadas" }));

    expect(await screen.findByRole("button", { name: "Projeto Antigo, 0 assuntos" })).toBeInTheDocument();
    expect(screen.getByText("Arquivada")).toBeInTheDocument();
  });

  it("Given a folder with a color and a description, When listed, Then the title, description and color name show", async () => {
    const described = { ...atlas, description: "Tudo do lançamento", color: "purple" as const };
    const server = organizationServer({ subjects: allSubjects, groups: [described] });
    renderApp(createFakeFetch(server.routes));

    await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });

    expect(screen.getByText("Tudo do lançamento")).toBeInTheDocument();
    expect(screen.getByText("Projeto Atlas").closest("section")).toHaveAttribute("data-color", "purple");
  });

  it("Given locked subjects and folders, When listed, Then a Travado mark shows on each", async () => {
    const lockedSubject = { ...allSubjects[0], locked: true };
    const server = organizationServer({
      subjects: [lockedSubject, ...allSubjects.slice(1)] as typeof allSubjects,
      groups: [{ ...home, locked: true }, atlas],
    });
    renderApp(createFakeFetch(server.routes));

    await screen.findByRole("button", { name: "Casa, 0 assuntos" });

    expect(within(rowOf("Chamados de produção")).getByText("Travado")).toBeInTheDocument();
    expect(screen.getByText("Travada")).toBeInTheDocument();
  });

  it("Given the folders fail to load, When the panel opens, Then subjects still list and a message explains", async () => {
    const server = organizationServer({ subjects: allSubjects.slice(2) });
    server.routes["GET /api/groups"] = () => json({ error: { code: "internal", message: "down" } }, 500);
    renderApp(createFakeFetch(server.routes));

    expect(await screen.findByText("Reforma da cozinha")).toBeInTheDocument();
    expect(await screen.findByText("Não foi possível carregar as pastas.")).toBeInTheDocument();
  });

  it("Given the closed filter, When the owner picks Encerrados, Then folders without closed subjects are left out", async () => {
    const closed = { ...allSubjects[0], state: "closed" as const };
    const server = organizationServer({
      subjects: [closed, ...allSubjects.slice(1)] as typeof allSubjects,
      groups: [atlas, home],
    });
    const { user } = renderApp(createFakeFetch(server.routes));
    await screen.findByRole("button", { name: "Casa, 0 assuntos" });

    await user.click(screen.getByRole("button", { name: "Encerrados" }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Casa, 0 assuntos" })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Projeto Atlas, 1 assunto" })).toBeInTheDocument();
  });
});
