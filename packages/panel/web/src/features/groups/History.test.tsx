import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChangeView } from "../../api/types.js";
import { createFakeFetch, json, makeChange, minutesAgo } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas } from "./fixtures.js";

const kitchenTarget = { kind: "subject", id: "s-kitchen" } as const;

const firstRename = makeChange({
  id: "c1",
  op: "subject_rename",
  actor: "owner",
  target: kitchenTarget,
  fields: ["title"],
  before: { title: "Obra" },
  after: { title: "Cozinha" },
  at: minutesAgo(60),
});
const secondRename = makeChange({
  id: "c2",
  op: "subject_rename",
  actor: "assistant",
  reason: "Nome mais claro para a obra",
  target: kitchenTarget,
  fields: ["title"],
  before: { title: "Cozinha" },
  after: { title: "Reforma da cozinha" },
  at: minutesAgo(10),
});

async function openHistory(
  changes: ChangeView[],
  setup?: (server: ReturnType<typeof organizationServer>) => void,
) {
  const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
  server.state.changes = changes;
  setup?.(server);
  const fake = createFakeFetch(server.routes);
  const view = renderApp(fake);
  await view.user.click(await screen.findByRole("button", { name: "Ações de Reforma da cozinha" }));
  await view.user.click(screen.getByRole("menuitem", { name: "Histórico" }));
  const dialog = await screen.findByRole("dialog", { name: "Histórico de “Reforma da cozinha”" });
  return { ...view, fake, server, dialog };
}

describe("history of a subject", () => {
  it("Given changes by the owner and the assistant, When the history opens, Then each shows author, what was done, reason and before and after", async () => {
    const { dialog, fake } = await openHistory([secondRename, firstRename]);

    const cards = await within(dialog)
      .findAllByRole("listitem", {}, { timeout: 3000 })
      .then((all) => all.filter((item) => item.classList.contains("change-card")));
    expect(cards).toHaveLength(2);
    expect(within(cards[0] as HTMLElement).getByText("O assistente")).toBeInTheDocument();
    expect(
      within(cards[0] as HTMLElement).getByText("renomeou o assunto “Cozinha” para “Reforma da cozinha”"),
    ).toBeInTheDocument();
    expect(
      within(cards[0] as HTMLElement).getByText("Motivo: Nome mais claro para a obra"),
    ).toBeInTheDocument();
    expect(within(cards[0] as HTMLElement).getByText("Antes: Cozinha")).toBeInTheDocument();
    expect(within(cards[0] as HTMLElement).getByText("Depois: Reforma da cozinha")).toBeInTheDocument();
    expect(within(cards[1] as HTMLElement).getByText("Você")).toBeInTheDocument();
    const request = fake.calls.find((c) => c.url.pathname === "/api/changes");
    expect(request?.url.searchParams.get("subjectId")).toBe("s-kitchen");
    expect(request?.url.searchParams.get("includeUndone")).toBe("true");
  });

  it("Given a later change that blocks an older one, When the history opens, Then the older one explains which change must be undone first (AC-O-52)", async () => {
    const { dialog } = await openHistory([secondRename, firstRename], (server) => {
      server.state.undoPreviews["change:c1"] = {
        ok: false,
        blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s-kitchen" }],
      };
    });

    const note = await within(dialog).findByText("Ainda não dá para desfazer.");

    const box = note.closest(".undo-blocked") as HTMLElement;
    expect(within(box).getByText("Antes, desfaça esta alteração posterior:")).toBeInTheDocument();
    expect(
      within(box).getByText("O assistente renomeou o assunto “Cozinha” para “Reforma da cozinha”"),
    ).toBeInTheDocument();
    const older = note.closest(".change-card") as HTMLElement;
    expect(within(older).queryByRole("button", { name: "Desfazer" })).not.toBeInTheDocument();
    const newer = within(dialog).getAllByRole("button", { name: "Desfazer" });
    expect(newer).toHaveLength(1);
  });

  it("Given a blocked change, When the owner uses Ir para essa alteração, Then the focus moves to the change that blocks it", async () => {
    const { dialog, user } = await openHistory([secondRename, firstRename], (server) => {
      server.state.undoPreviews["change:c1"] = {
        ok: false,
        blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s-kitchen" }],
      };
    });

    await user.click(await within(dialog).findByRole("button", { name: "Ir para essa alteração" }));

    expect(document.activeElement?.id).toBe("change-card-c2");
  });

  it("Given an undo the server refuses as blocked, When the owner presses Desfazer, Then the message explains and the card shows what blocks it", async () => {
    const { dialog, user, server, fake } = await openHistory([secondRename, firstRename]);
    fake.setRoute("POST /api/organize/undo", () => {
      server.state.undoPreviews["change:c1"] = {
        ok: false,
        blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s-kitchen" }],
      };
      return json(
        {
          error: {
            code: "undo_blocked",
            message: "x",
            details: {
              blockedBy: [
                { changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s-kitchen" },
              ],
            },
          },
        },
        409,
      );
    });
    const buttons = await within(dialog).findAllByRole("button", { name: "Desfazer" });

    await user.click(buttons[1] as HTMLElement);

    expect(
      await within(dialog).findByText(/Ainda não dá para desfazer: há uma alteração posterior/),
    ).toBeInTheDocument();
    expect(await within(dialog).findByText("Ainda não dá para desfazer.")).toBeInTheDocument();
  });

  it("Given a change that can be undone, When the owner presses Desfazer, Then the undo is sent for that change", async () => {
    const { dialog, user, fake } = await openHistory([secondRename]);

    await user.click(await within(dialog).findByRole("button", { name: "Desfazer" }));

    const undo = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/organize/undo");
    expect(undo?.body).toEqual({ changeId: "c2" });
  });

  it("Given the steps of one batch, When the history opens, Then they share one card and one button undoes the whole batch", async () => {
    const move = makeChange({
      id: "c3",
      op: "subject_move",
      actor: "assistant",
      reason: "Agrupar por projeto",
      target: kitchenTarget,
      fields: ["groupId"],
      before: { groupId: null },
      after: { groupId: "g-atlas" },
      batchId: "b1",
    });
    const rename = makeChange({
      id: "c4",
      op: "subject_edit",
      actor: "assistant",
      reason: "Agrupar por projeto",
      target: kitchenTarget,
      fields: ["status"],
      before: { status: "" },
      after: { status: "Em andamento" },
      batchId: "b1",
    });
    const { dialog, user, fake } = await openHistory([move, rename]);

    expect(
      await within(dialog).findByText("colocou “Reforma da cozinha” na pasta “Projeto Atlas”"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("Parte de um lote: desfazer desfaz o lote inteiro.")).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: "Desfazer o lote" })).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Desfazer o lote" }));

    const undo = fake.calls.find(
      (c) =>
        c.method === "POST" &&
        c.url.pathname === "/api/organize/undo" &&
        !(c.body as { dryRun?: boolean }).dryRun,
    );
    expect(undo?.body).toEqual({ batchId: "b1" });
    // The preview of a batch is a dry run of the same undo.
    const preview = fake.calls.find((c) => (c.body as { dryRun?: boolean } | undefined)?.dryRun === true);
    expect(preview?.body).toEqual({ batchId: "b1", dryRun: true });
  });

  it("Given a change that was already undone, When the history opens, Then it is marked as undone and offers no button", async () => {
    const undone = { ...secondRename, undone: true, undoneBy: "c9" };
    const { dialog } = await openHistory([undone]);

    const badge = await within(dialog).findByText("Desfeita", { selector: ".badge" });

    expect(
      within(badge.closest(".change-card") as HTMLElement).queryByRole("button", { name: "Desfazer" }),
    ).not.toBeInTheDocument();
  });

  it("Given nothing was changed, When the history opens, Then it says so", async () => {
    const { dialog } = await openHistory([]);

    expect(await within(dialog).findByText("Nada foi alterado aqui ainda.")).toBeInTheDocument();
  });

  it("Given the history window, When the owner presses Escape, Then it closes and the focus returns to the menu button", async () => {
    const { user } = await openHistory([secondRename]);

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ações de Reforma da cozinha" })).toHaveFocus();
  });
});

describe("history of a folder", () => {
  it("Given a folder, When the owner opens its history, Then the changes of that folder are requested and described", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    server.state.changes = [
      makeChange({
        id: "g1",
        op: "group_edit",
        actor: "owner",
        target: { kind: "group", id: "g-atlas" },
        fields: ["title"],
        before: { title: "Atlas" },
        after: { title: "Projeto Atlas" },
      }),
    ];
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await user.click(await screen.findByRole("button", { name: "Ações da pasta Projeto Atlas" }));
    await user.click(screen.getByRole("menuitem", { name: "Histórico" }));

    const dialog = await screen.findByRole("dialog", { name: "Histórico da pasta “Projeto Atlas”" });

    expect(
      await within(dialog).findByText("renomeou a pasta “Atlas” para “Projeto Atlas”"),
    ).toBeInTheDocument();
    const request = fake.calls.find((c) => c.url.pathname === "/api/changes");
    expect(request?.url.searchParams.get("groupId")).toBe("g-atlas");
  });
});
