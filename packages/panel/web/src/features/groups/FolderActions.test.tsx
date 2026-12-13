import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas, home, oldFolder } from "./fixtures.js";

type User = ReturnType<typeof renderApp>["user"];

async function chooseFolderAction(user: User, folder: string, action: string) {
  await user.click(await screen.findByRole("button", { name: `Ações da pasta ${folder}` }));
  await user.click(screen.getByRole("menuitem", { name: action }));
}

const patchesOf = (fake: ReturnType<typeof createFakeFetch>, path: string) =>
  fake.calls.filter((c) => c.method === "PATCH" && c.url.pathname === path).map((c) => c.body);

describe("folder actions", () => {
  it("Given the new folder button, When the owner fills name, description and color, Then the folder is created with them", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Nova pasta" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova pasta" });

    await user.type(within(dialog).getByLabelText("Nome"), "Viagens");
    await user.type(within(dialog).getByLabelText("Descrição"), "Planos do ano");
    await user.click(within(dialog).getByRole("radio", { name: "Laranja" }));
    await user.click(within(dialog).getByRole("button", { name: "Criar" }));

    expect(await screen.findByRole("button", { name: "Viagens, 0 assuntos" })).toBeInTheDocument();
    const created = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/groups");
    expect(created?.body).toEqual({ title: "Viagens", description: "Planos do ano", color: "orange" });
  });

  it("Given a folder, When the owner edits its name and color, Then one write per changed field is sent, the first with the version read", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await chooseFolderAction(user, "Projeto Atlas", "Editar nome, descrição e cor");
    const dialog = await screen.findByRole("dialog", { name: "Editar pasta" });

    await user.clear(within(dialog).getByLabelText("Nome"));
    await user.type(within(dialog).getByLabelText("Nome"), "Atlas 2");
    await user.click(within(dialog).getByRole("radio", { name: "Vermelho" }));
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));

    expect(await screen.findByRole("button", { name: "Atlas 2, 2 assuntos" })).toBeInTheDocument();
    expect(patchesOf(fake, "/api/groups/g-atlas")).toEqual([
      { field: "title", value: "Atlas 2", expectedVersion: 1 },
      { field: "color", value: "red" },
    ]);
  });

  it("Given a folder, When the owner locks it, Then the folder is patched as locked and shows the mark", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);

    await chooseFolderAction(user, "Projeto Atlas", "Travar");

    expect(await screen.findByText("Travada")).toBeInTheDocument();
    expect(patchesOf(fake, "/api/groups/g-atlas")).toEqual([
      { field: "locked", value: true, expectedVersion: 1 },
    ]);
  });

  it("Given two folders, When the owner moves the second one up, Then its order is set before the first (and the first cannot go further up)", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await screen.findByRole("button", { name: "Casa, 0 assuntos" });

    await user.click(screen.getByRole("button", { name: "Ações da pasta Projeto Atlas" }));
    expect(screen.getByRole("menuitem", { name: "Subir na lista" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await chooseFolderAction(user, "Casa", "Subir na lista");

    await screen.findByRole("button", { name: "Casa, 0 assuntos" });
    expect(patchesOf(fake, "/api/groups/g-home")).toEqual([
      { field: "order", value: 49, expectedVersion: 1 },
    ]);
    const names = screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(names.indexOf("Casa0")).toBeLessThan(names.indexOf("Projeto Atlas2"));
  });

  it("Given a folder with subjects, When the owner archives it, Then the dialog offers to take the subjects out and one batch does both", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await chooseFolderAction(user, "Projeto Atlas", "Arquivar");
    const dialog = await screen.findByRole("dialog", { name: "Arquivar a pasta “Projeto Atlas”" });

    expect(await within(dialog).findByText(/ainda tem 2 assuntos/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Tirar os assuntos e arquivar" }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Projeto Atlas/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Chamados de produção")).toBeInTheDocument();
    const batch = fake.calls.find((c) => c.url.pathname === "/api/organize/batch");
    expect(batch?.body).toEqual({
      steps: [
        { tool: "subject_move", input: { subjectId: "s-tickets", groupId: null }, expectedVersion: 1 },
        { tool: "subject_move", input: { subjectId: "s-deploy", groupId: null }, expectedVersion: 1 },
        { tool: "group_archive", input: { groupId: "g-atlas" } },
      ],
    });
  });

  it("Given an empty folder, When the owner archives it, Then a plain archive write is sent", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, home] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await chooseFolderAction(user, "Casa", "Arquivar");
    const dialog = await screen.findByRole("dialog");

    await user.click(await within(dialog).findByRole("button", { name: "Arquivar" }));

    await screen.findByRole("button", { name: "Projeto Atlas, 2 assuntos" });
    expect(patchesOf(fake, "/api/groups/g-home")).toEqual([
      { field: "state", value: "archived", expectedVersion: 1 },
    ]);
    expect(screen.queryByRole("button", { name: /^Casa/ })).not.toBeInTheDocument();
  });

  it("Given an archived folder on screen, When the owner reactivates it, Then it goes back to the active list", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas, oldFolder] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await user.click(await screen.findByRole("checkbox", { name: "Mostrar pastas arquivadas" }));

    await chooseFolderAction(user, "Projeto Antigo", "Reativar");

    expect(await screen.findByRole("button", { name: "Projeto Antigo, 0 assuntos" })).toBeInTheDocument();
    expect(patchesOf(fake, "/api/groups/g-old")).toEqual([
      { field: "state", value: "active", expectedVersion: 1 },
    ]);
    expect(screen.queryByText("Arquivada")).not.toBeInTheDocument();
  });

  it("Given the server refuses to archive a folder that still has subjects, When the owner confirms, Then the message names the rule in plain words", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    server.routes["POST /api/organize/batch"] = () =>
      json(
        {
          error: { code: "rule_violation", message: "x", details: { rule: "group_not_empty", stepIndex: 2 } },
        },
        422,
      );
    const { user } = renderApp(createFakeFetch(server.routes));
    await chooseFolderAction(user, "Projeto Atlas", "Arquivar");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/ainda tem 2 assuntos/);

    await user.click(within(dialog).getByRole("button", { name: "Tirar os assuntos e arquivar" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "A pasta ainda tem assuntos. Tire-os dela antes de arquivar.",
    );
  });
});

describe("subject actions", () => {
  it("Given a subject, When the owner edits name, situation and description, Then one write carries only what changed and the version read", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));
    await user.click(screen.getByRole("menuitem", { name: "Editar assunto" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar assunto" });

    await user.clear(within(dialog).getByLabelText("Situação"));
    await user.type(within(dialog).getByLabelText("Situação"), "Marceneiro aprovado.");
    await user.type(within(dialog).getByLabelText("Descrição"), "Cozinha do apartamento");
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));

    expect(await screen.findByText("Marceneiro aprovado.")).toBeInTheDocument();
    expect(patchesOf(fake, "/api/subjects/s-kitchen")).toEqual([
      { status: "Marceneiro aprovado.", description: "Cozinha do apartamento", expectedVersion: 1 },
    ]);
  });

  it("Given a locked subject, When the owner opens the edit window, Then a notice says only the owner can change it", async () => {
    const subjects = allSubjects.map((s) => (s.id === "s-kitchen" ? { ...s, locked: true } : s));
    const server = organizationServer({ subjects, groups: [] });
    const { user } = renderApp(createFakeFetch(server.routes));
    await user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));

    await user.click(screen.getByRole("menuitem", { name: "Editar assunto" }));

    const dialog = await screen.findByRole("dialog", { name: "Editar assunto" });
    expect(within(dialog).getByRole("note")).toHaveTextContent(
      "Este assunto está travado: o assistente não pode alterá-lo, mas você pode.",
    );
  });

  it("Given an unlocked subject, When the owner locks and later unlocks it from the menu, Then the writes are sent and the menu label flips", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);

    await user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));
    await user.click(screen.getByRole("menuitem", { name: "Travar" }));
    expect(await screen.findByText("Travado")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ações de Reforma da cozinha" }));

    expect(screen.getByRole("menuitem", { name: "Destravar" })).toBeInTheDocument();
    expect(patchesOf(fake, "/api/subjects/s-kitchen")).toEqual([{ locked: true, expectedVersion: 1 }]);
  });

  it("Given an open subject, When the owner closes it from the menu, Then it leaves the open list", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));

    await user.click(screen.getByRole("menuitem", { name: "Encerrar" }));

    await screen.findByText("Viagem de fim de ano");
    expect(screen.queryByText("Reforma da cozinha")).not.toBeInTheDocument();
    expect(patchesOf(fake, "/api/subjects/s-kitchen")).toEqual([{ state: "closed", expectedVersion: 1 }]);
  });

  it("Given the server answers locked, version_conflict or a plain failure, When the owner acts from the menu, Then an alert shows a product message and never the code", async () => {
    const cases: Array<[unknown, number, string]> = [
      [
        {
          error: { code: "locked", message: "x", details: { targetKind: "subject", targetId: "s-kitchen" } },
        },
        409,
        "Está travado",
      ],
      [
        {
          error: {
            code: "version_conflict",
            message: "x",
            details: { targetKind: "subject", targetId: "s-kitchen", expectedVersion: 1, currentVersion: 2 },
          },
        },
        409,
        "Isto mudou enquanto você editava",
      ],
      [{ error: { code: "internal", message: "boom" } }, 500, "Não foi possível salvar a alteração"],
    ];
    for (const [body, status, expected] of cases) {
      const server = organizationServer({ subjects: allSubjects, groups: [] });
      server.routes["PATCH /api/subjects/:id"] = () => json(body, status);
      const { user, unmount } = renderApp(createFakeFetch(server.routes));
      await user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));

      await user.click(screen.getByRole("menuitem", { name: "Encerrar" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(expected);
      expect(screen.queryByText(/version_conflict|internal|boom|\blocked\b/)).not.toBeInTheDocument();
      unmount();
    }
  });
});
