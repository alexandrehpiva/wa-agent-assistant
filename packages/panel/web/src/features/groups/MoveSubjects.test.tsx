import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas, home } from "./fixtures.js";

async function openMoveDialog(user: ReturnType<typeof renderApp>["user"], title: string) {
  await user.click(await screen.findByRole("button", { name: `Ações de ${title}` }));
  await user.click(screen.getByRole("menuitem", { name: "Mover para a pasta" }));
  return screen.findByRole("dialog", { name: "Mover para a pasta" });
}

describe("moving subjects into folders", () => {
  it("Given a subject outside any folder, When the owner opens its move menu, Then the active folders, Fora de pasta and a new folder are offered", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const { user } = renderApp(createFakeFetch(server.routes));

    const dialog = await openMoveDialog(user, "Reforma da cozinha");

    expect(within(dialog).getByText("Mover “Reforma da cozinha”")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Fora de pasta/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Projeto Atlas" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Casa" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Nome da nova pasta")).toBeInTheDocument();
  });

  it("Given the move dialog, When the owner picks a folder, Then the subject is edited with its version and the list shows it in that folder", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    const dialog = await openMoveDialog(user, "Reforma da cozinha");

    await user.click(within(dialog).getByRole("button", { name: "Projeto Atlas" }));

    expect(await screen.findByRole("button", { name: "Projeto Atlas, 3 assuntos" })).toBeInTheDocument();
    const patch = fake.calls.find(
      (c) => c.method === "PATCH" && c.url.pathname === "/api/subjects/s-kitchen",
    );
    expect(patch?.body).toEqual({ groupId: "g-atlas", expectedVersion: 1 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Given a subject in a folder, When the move dialog opens, Then the folder it is in is marked and cannot be chosen again", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    const dialog = await openMoveDialog(user, "Chamados de produção");

    const here = within(dialog).getByRole("button", { name: /Projeto Atlas/ });
    await user.click(here);

    expect(here).toBeDisabled();
    expect(within(here).getByText("Atual")).toBeInTheDocument();
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(dialog).toBeInTheDocument();
  });

  it("Given a subject in a folder, When the owner chooses Fora de pasta, Then it is taken out of the folder", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    const dialog = await openMoveDialog(user, "Chamados de produção");
    expect(within(dialog).getByText("Atual")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: /Fora de pasta/ }));

    expect(await screen.findByRole("button", { name: "Projeto Atlas, 1 assunto" })).toBeInTheDocument();
    const patch = fake.calls.find(
      (c) => c.method === "PATCH" && c.url.pathname === "/api/subjects/s-tickets",
    );
    expect(patch?.body).toEqual({ groupId: null, expectedVersion: 1 });
  });

  it("Given the move dialog, When the owner types a new folder name, Then one batch creates the folder and moves the subject into it", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    const dialog = await openMoveDialog(user, "Viagem de fim de ano");

    await user.type(within(dialog).getByLabelText("Nome da nova pasta"), "Viagens");
    await user.click(within(dialog).getByRole("button", { name: "Criar e mover" }));

    expect(await screen.findByRole("button", { name: "Viagens, 1 assunto" })).toBeInTheDocument();
    const batch = fake.calls.find((c) => c.url.pathname === "/api/organize/batch");
    expect(batch?.body).toEqual({
      steps: [
        { tool: "group_create", input: { title: "Viagens" }, as: "new-folder" },
        {
          tool: "subject_move",
          input: { subjectId: "s-trip", groupId: { ref: "new-folder" } },
          expectedVersion: 1,
        },
      ],
    });
  });

  it("Given selection mode, When the owner selects two subjects and moves them, Then one batch moves both and the selection ends", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    await user.click(screen.getByRole("button", { name: "Selecionar" }));
    await user.click(screen.getByRole("checkbox", { name: "Selecionar Reforma da cozinha" }));
    await user.click(screen.getByRole("checkbox", { name: "Selecionar Viagem de fim de ano" }));
    expect(screen.getByText("2 assuntos selecionados")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Mover para a pasta" }));
    const dialog = await screen.findByRole("dialog", { name: "Mover para a pasta" });
    expect(within(dialog).getByText("Mover 2 assuntos")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Casa" }));

    expect(await screen.findByRole("button", { name: "Casa, 2 assuntos" })).toBeInTheDocument();
    const batch = fake.calls.find((c) => c.url.pathname === "/api/organize/batch");
    expect(batch?.body).toEqual({
      steps: [
        { tool: "subject_move", input: { subjectId: "s-kitchen", groupId: "g-home" }, expectedVersion: 1 },
        { tool: "subject_move", input: { subjectId: "s-trip", groupId: "g-home" }, expectedVersion: 1 },
      ],
    });
    expect(screen.queryByText("2 assuntos selecionados")).not.toBeInTheDocument();
  });

  it("Given selection mode with nothing selected, When the owner looks at the bar, Then Mover is disabled", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const { user } = renderApp(createFakeFetch(server.routes));
    await screen.findByText("Reforma da cozinha");

    await user.click(screen.getByRole("button", { name: "Selecionar" }));

    expect(screen.getByRole("button", { name: "Mover para a pasta" })).toBeDisabled();
  });

  it("Given a locked subject, When the owner opens the move dialog, Then a notice says only the owner can change it, and after moving a notice confirms it", async () => {
    const subjects = allSubjects.map((s) => (s.id === "s-kitchen" ? { ...s, locked: true } : s));
    const server = organizationServer({ subjects, groups: [atlas] });
    const { user } = renderApp(createFakeFetch(server.routes));
    const dialog = await openMoveDialog(user, "Reforma da cozinha");

    expect(within(dialog).getByRole("note")).toHaveTextContent("Este assunto está travado");
    await user.click(within(dialog).getByRole("button", { name: "Projeto Atlas" }));

    expect(
      await screen.findByText("Você alterou algo que está travado para o assistente."),
    ).toBeInTheDocument();
  });

  it("Given the server refuses the move, When the owner picks a folder, Then the dialog stays open with a message of the product, not the code", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    server.routes["PATCH /api/subjects/:id"] = () =>
      json(
        { error: { code: "rule_violation", message: "internal text", details: { rule: "group_archived" } } },
        422,
      );
    const { user } = renderApp(createFakeFetch(server.routes));
    const dialog = await openMoveDialog(user, "Reforma da cozinha");

    await user.click(within(dialog).getByRole("button", { name: "Projeto Atlas" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Esta pasta está arquivada. Reative-a para usá-la.",
    );
    expect(screen.queryByText(/rule_violation|group_archived|internal text/)).not.toBeInTheDocument();
  });
});
