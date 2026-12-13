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

  it("Given the undo of a subject creation that already holds messages, When the owner presses Desfazer, Then the message says why instead of naming a later change", async () => {
    const { dialog, user, fake } = await openHistory([secondRename]);
    fake.setRoute("POST /api/organize/undo", () =>
      json(
        {
          error: {
            code: "rule_violation",
            message: "x",
            details: { rule: "tombstone_not_empty", targetKind: "subject", targetId: "s-kitchen" },
          },
        },
        422,
      ),
    );

    await user.click(await within(dialog).findByRole("button", { name: "Desfazer" }));

    expect(
      await within(dialog).findByText("Não dá para desfazer a criação: o assunto já tem mensagens."),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/há uma alteração posterior/)).not.toBeInTheDocument();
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
    expect(
      within(dialog).getByText("Parte de um conjunto de 2 alterações: desfazer volta todas de uma vez."),
    ).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: "Desfazer tudo" })).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Desfazer tudo" }));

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

describe("undoing a whole set of changes made together", () => {
  const batchChange = (id: string, op: ChangeView["op"], extra: Partial<ChangeView> = {}) =>
    makeChange({
      id,
      op,
      actor: "assistant",
      reason: "Mesmo assunto criado duas vezes",
      target: kitchenTarget,
      batchId: "b-merge",
      ...extra,
    });
  const mergeBatch = [
    batchChange("bm1", "events_move", { target: { kind: "subject", id: "s-trip" }, affectedEventCount: 3 }),
    batchChange("bm2", "subject_redirect", {
      fields: ["state", "mergedInto"],
      before: { state: "open" },
      after: { state: "merged", mergedInto: "s-trip" },
    }),
  ];
  const laterRename = makeChange({
    id: "later1",
    op: "subject_rename",
    actor: "owner",
    target: { kind: "subject", id: "s-trip" },
    fields: ["title"],
    before: { title: "Viagem" },
    after: { title: "Viagem de fim de ano" },
    at: minutesAgo(1),
  });
  const blocker = {
    changeId: "later1",
    op: "subject_rename",
    targetKind: "subject",
    targetId: "s-trip",
  } as const;

  /** The history of the source lists only the batch; the blocking change belongs to the destination's history. */
  function listOnlyTheBatch(server: ReturnType<typeof organizationServer>) {
    server.routes["GET /api/changes"] = ({ url }) => {
      const changeId = url.searchParams.get("changeId");
      return json({ changes: changeId ? [laterRename].filter((c) => c.id === changeId) : mergeBatch });
    };
  }

  it("Given a merge by the assistant, When the history opens, Then one card names the merge and one button undoes it all", async () => {
    const { dialog } = await openHistory(mergeBatch);

    expect(
      await within(dialog).findByText("mesclou “Reforma da cozinha” em “Viagem de fim de ano”"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("Parte de um conjunto de 2 alterações: desfazer volta todas de uma vez."),
    ).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: "Desfazer tudo" })).toHaveLength(1);
    expect(dialog.textContent).not.toMatch(/lote|dryRun|batch/i);
  });

  it("Given a later change that blocks the whole set, When the history opens, Then the card names that change even if it is in another subject's history (AC-O-52 for the batch)", async () => {
    const { dialog, fake } = await openHistory(mergeBatch, (server) => {
      server.state.undoPreviews["batch:b-merge"] = { ok: false, blockedBy: [blocker] };
      listOnlyTheBatch(server);
    });

    expect(await within(dialog).findByText("Ainda não dá para desfazer.")).toBeInTheDocument();
    expect(
      await within(dialog).findByText("Você renomeou o assunto “Viagem” para “Viagem de fim de ano”"),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Desfazer tudo" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Ir para essa alteração" })).not.toBeInTheDocument();
    expect(fake.calls.some((c) => c.url.searchParams.get("changeId") === "later1")).toBe(true);
  });

  it("Given the undo of the set is refused as blocked, When the owner presses Desfazer tudo, Then the message explains and the card shows what blocks it", async () => {
    const { dialog, user, fake, server } = await openHistory(mergeBatch, listOnlyTheBatch);
    fake.setRoute("POST /api/organize/undo", ({ body }) => {
      if ((body as { dryRun?: boolean }).dryRun) {
        return json(server.state.undoPreviews["batch:b-merge"] ?? { ok: true, blockedBy: [] });
      }
      server.state.undoPreviews["batch:b-merge"] = { ok: false, blockedBy: [blocker] };
      return json({ error: { code: "undo_blocked", message: "x", details: { blockedBy: [blocker] } } }, 409);
    });

    await user.click(await within(dialog).findByRole("button", { name: "Desfazer tudo" }));

    expect(
      await within(dialog).findByText(/Ainda não dá para desfazer: há uma alteração posterior/),
    ).toBeInTheDocument();
    expect(await within(dialog).findByText("Ainda não dá para desfazer.")).toBeInTheDocument();
    expect(await within(dialog).findByText(/Você renomeou o assunto “Viagem”/)).toBeInTheDocument();
  });

  it.each([
    [
      "rate_limited",
      429,
      { limit: 60, windowSec: 3600, retryAfterSec: 9 },
      "Muitas alterações em pouco tempo. Tente de novo em instantes.",
    ],
    [
      "locked",
      409,
      { targetKind: "subject", targetId: "s-kitchen" },
      "Está travado: só você pode alterar. Destrave antes de pedir ao assistente.",
    ],
  ])(
    "Given the undo of the set fails with %s, When Desfazer tudo is pressed, Then an alert gives the reason in plain words",
    async (code, status, details, message) => {
      const { dialog, user, fake } = await openHistory(mergeBatch);
      fake.setRoute("POST /api/organize/undo", ({ body }) =>
        (body as { dryRun?: boolean }).dryRun
          ? json({ ok: true, blockedBy: [] })
          : { status, json: { error: { code, message: "x", details } } },
      );

      await user.click(await within(dialog).findByRole("button", { name: "Desfazer tudo" }));

      expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
    },
  );

  it("Given the set was undone, When the history opens, Then the card says so and offers no button", async () => {
    const undone = mergeBatch.map((change) => ({ ...change, undone: true, undoneBy: "u1" }));
    const { dialog } = await openHistory(undone);

    const badge = await within(dialog).findByText("Desfeita", { selector: ".badge" });

    expect(
      within(badge.closest(".change-card") as HTMLElement).queryByRole("button", { name: "Desfazer tudo" }),
    ).not.toBeInTheDocument();
  });
});
