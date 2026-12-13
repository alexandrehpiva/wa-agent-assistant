import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeFetch, FakeEventSource, json, makeChange } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects } from "../groups/fixtures.js";
import {
  makeProposal,
  mergeProposal,
  mergeSteps,
  previewOf,
  proposalsServer,
  reorganize,
  reorganizeSteps,
  staleError,
} from "./fixtures.js";

type Setup = Parameters<typeof proposalsServer>;

async function openProposals(proposals = [reorganize, mergeProposal], overrides?: Setup[1]) {
  const { server, state } = proposalsServer(proposals, overrides);
  const fake = createFakeFetch(server.routes);
  const view = renderApp(fake, "#/sugestoes");
  await screen.findByRole("heading", { level: 2, name: "Sugestões do assistente" });
  return { ...view, fake, server, state };
}

const cardOf = async (title: string) => {
  const card = await screen.findByRole("listitem", { name: title });
  await within(card).findAllByRole("checkbox");
  return card;
};

afterEach(() => vi.useRealTimers());

describe("the card of a suggestion", () => {
  it("Given a pending suggestion, When the screen opens, Then it shows who suggested, why and each step in plain words with a checkbox", async () => {
    await openProposals();

    const card = await cardOf("Juntar os chamados em uma pasta");

    expect(within(card).getByText(/O assistente sugeriu/)).toBeInTheDocument();
    expect(
      within(card).getByText("Os dois assuntos tratam do mesmo projeto e ficam melhor juntos."),
    ).toBeInTheDocument();
    const steps = within(card).getAllByRole("checkbox");
    expect(steps).toHaveLength(4);
    for (const box of steps) expect(box).toBeChecked();
    expect(within(card).getByRole("checkbox", { name: "Criar a pasta “Chamados”" })).toBeInTheDocument();
    expect(
      within(card).getByRole("checkbox", { name: "Colocar “Chamados de produção” na pasta “Chamados”" }),
    ).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Aplicar" })).toBeEnabled();
    expect(within(card).getByRole("button", { name: "Recusar" })).toBeEnabled();
  });

  it("Given a suggestion made by a work session, When shown, Then the author is named as such", async () => {
    await openProposals();

    const card = await cardOf("Mesclar a reforma na viagem");

    expect(within(card).getByText(/Uma sessão de trabalho sugeriu/)).toBeInTheDocument();
    expect(
      within(card).getByText("Mesclar “Reforma da cozinha” em “Viagem de fim de ano”"),
    ).toBeInTheDocument();
  });

  it("Given the page, Then no word of the inside shows in any card", async () => {
    await openProposals();
    await cardOf("Mesclar a reforma na viagem");

    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(
      /lote|dryRun|batch|payload|skipSteps|proposta de ferramenta|\bator\b|subject_|events_move/i,
    );
  });

  it("Given no suggestion waits, When the screen opens, Then it says so", async () => {
    await openProposals([]);

    expect(await screen.findByText("Nenhuma sugestão esperando por você.")).toBeInTheDocument();
  });

  it("Given the suggestions cannot be read, When the screen opens, Then an alert says so", async () => {
    const { server } = proposalsServer([]);
    server.routes["GET /api/proposals"] = () => ({
      status: 500,
      json: { error: { code: "internal", message: "x" } },
    });
    renderApp(createFakeFetch(server.routes), "#/sugestoes");

    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível carregar as sugestões.");
  });
});

describe("applying a suggestion", () => {
  it("Given one of four steps unchecked, When the owner presses Aplicar, Then the others apply, the card says applied and links to what changed (AC-O-45)", async () => {
    const { user, state, fake } = await openProposals();
    const card = await cardOf("Juntar os chamados em uma pasta");
    await user.click(
      within(card).getByRole("checkbox", { name: /Renomear o assunto “Viagem de fim de ano”/ }),
    );

    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    expect(await within(card).findByText(/Aplicada com 3 passos\./)).toBeInTheDocument();
    expect(state.applied).toEqual([{ id: "p1", skipSteps: [3] }]);
    expect(within(card).getByText("Aplicada", { selector: ".badge" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Aplicar" })).not.toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "Ver o que mudou" }));

    const history = await screen.findByRole("dialog", {
      name: "Alterações da sugestão “Juntar os chamados em uma pasta”",
    });
    expect(await within(history).findByText("criou a pasta “Chamados”")).toBeInTheDocument();
    expect(
      fake.calls.some(
        (c) => c.url.pathname === "/api/changes" && c.url.searchParams.get("batchId") === "b-proposal",
      ),
    ).toBe(true);
  });

  it("Given every step checked, When Aplicar is pressed, Then no step is skipped and an undo notice for the whole set appears", async () => {
    const { user, state, server } = await openProposals();
    server.state.changes = [
      makeChange({
        id: "pc1",
        op: "group_create",
        actor: "owner",
        target: { kind: "group", id: "g-new" },
        fields: ["title"],
        after: { title: "Chamados" },
        batchId: "b-proposal",
      }),
    ];
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    await waitFor(() => expect(state.applied).toEqual([{ id: "p1", skipSteps: undefined }]));
    const region = screen.getByRole("status", { name: "Avisos" });
    expect(await within(region).findByText("Você criou a pasta “Chamados”")).toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "Desfazer" }));
    expect(await within(region).findByText("Alteração desfeita.")).toBeInTheDocument();
  });

  it("Given the owner unchecks the step that creates a folder, When the card updates, Then the steps that depend on it are unchecked and explain why", async () => {
    const { user, state } = await openProposals();
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("checkbox", { name: "Criar a pasta “Chamados”" }));

    const dependents = within(card).getAllByRole("checkbox", { name: /na pasta “Chamados”/ });
    for (const box of dependents) {
      expect(box).not.toBeChecked();
      expect(box).toBeDisabled();
    }
    expect(within(card).getAllByText("Depende de um passo desmarcado.")).toHaveLength(2);
    await user.click(within(card).getByRole("button", { name: "Aplicar" }));
    await waitFor(() => expect(state.applied[0]?.skipSteps).toEqual([0, 1, 2]));
  });

  it("Given every step unchecked, When the card updates, Then Aplicar is off and the card says to mark at least one", async () => {
    const { user } = await openProposals([makeProposal({ id: "p3", steps: mergeSteps.slice(1, 2) })]);
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("checkbox"));

    expect(
      within(card).getByText("Nenhum passo marcado: marque ao menos um para aplicar."),
    ).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Aplicar" })).toBeDisabled();
  });

  it("Given a step on something the owner locked, When the card shows, Then the step is marked and the owner may still apply (AC-O-46)", async () => {
    const lockedSubjects = allSubjects.map((subject) =>
      subject.id === "s-deploy" ? { ...subject, locked: true } : subject,
    );
    const { server, state } = proposalsServer([reorganize]);
    server.state.subjects = lockedSubjects;
    const { user } = renderApp(createFakeFetch(server.routes), "#/sugestoes");
    const card = await cardOf("Juntar os chamados em uma pasta");

    expect(await within(card).findByText("Mexe em algo travado: só você pode alterar.")).toBeInTheDocument();
    expect(
      within(card).getByText(
        "Parte desta sugestão mexe em algo que você travou. Você pode aplicar mesmo assim.",
      ),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    await waitFor(() => expect(state.applied).toHaveLength(1));
  });

  it("Given a stored preview that refused a step only because of a lock, When shown, Then the step is marked locked, not invalid", async () => {
    const proposal = makeProposal({
      id: "p4",
      steps: reorganizeSteps,
      preview: previewOf(
        reorganizeSteps,
        { 2: "refused" },
        { 2: { code: "locked", details: { targetKind: "subject", targetId: "s-deploy" } } },
      ),
    });
    await openProposals([proposal]);
    const card = await cardOf("Juntar os chamados em uma pasta");

    expect(within(card).getByText("Mexe em algo travado: só você pode alterar.")).toBeInTheDocument();
    expect(within(card).getByRole("checkbox", { name: /Implantação do Atlas/ })).toBeEnabled();
    expect(within(card).queryByText(/Não vale mais/)).not.toBeInTheDocument();
  });
});

describe("a suggestion that went stale", () => {
  const stalePreview = previewOf(
    reorganizeSteps,
    { 3: "refused" },
    { 3: { code: "rule_violation", details: { rule: "subject_not_live" } } },
  );

  it("Given the server answers that it is out of date, When the owner presses Aplicar, Then the card shows the new preview and what no longer holds (409)", async () => {
    const { user } = await openProposals([reorganize], {
      "POST /api/proposals/:id/apply": () => staleError(stalePreview),
    });
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    expect(
      await within(card).findByText("A situação mudou desde que o assistente fez a sugestão."),
    ).toBeInTheDocument();
    expect(within(card).getByText("Desatualizada", { selector: ".badge" })).toBeInTheDocument();
    expect(
      within(card).getByText(
        "Não vale mais: Este assunto já foi mesclado ou arquivado e não pode mudar de situação.",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole("checkbox", { name: /Renomear o assunto/ })).toBeDisabled();
    expect(within(card).getByRole("checkbox", { name: /Renomear o assunto/ })).not.toBeChecked();
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "A situação mudou desde que o assistente fez a sugestão. Confira os passos de novo.",
    );
    expect(card.textContent).not.toMatch(/proposal_stale|rule_violation|subject_not_live/);
  });

  it("Given the stale card, When the owner applies what still holds, Then the step that no longer holds is left out of the request and the rest applies", async () => {
    const bodies: unknown[] = [];
    const { user } = await openProposals([reorganize], {
      "POST /api/proposals/:id/apply": ({ body }) => {
        bodies.push(body);
        if (bodies.length === 1) return staleError(stalePreview);
        return json({
          dryRun: false,
          ok: true,
          batchId: "b-proposal",
          steps: reorganizeSteps.slice(0, 3).map((step, index) => ({
            index,
            tool: step.tool,
            status: "applied",
            effect: null,
            error: null,
          })),
          totals: { subjects: [], groups: [] },
        });
      },
    });
    const card = await cardOf("Juntar os chamados em uma pasta");
    await user.click(within(card).getByRole("button", { name: "Aplicar" }));
    await within(card).findByText("A situação mudou desde que o assistente fez a sugestão.");

    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    expect(await within(card).findByText(/Aplicada com 3 passos\./)).toBeInTheDocument();
    expect(bodies).toEqual([{}, { skipSteps: [3] }]);
  });

  it("Given a preview that listed only the steps that were going to apply, When the 409 arrives, Then the refusal is matched to the right step", async () => {
    const remaining = reorganizeSteps.slice(0, 3);
    const onlyRemaining = previewOf(
      remaining,
      { 2: "refused" },
      {
        2: { code: "rule_violation", details: { rule: "group_archived" } },
      },
    );
    const { user } = await openProposals([reorganize], {
      "POST /api/proposals/:id/apply": () => staleError(onlyRemaining),
    });
    const card = await cardOf("Juntar os chamados em uma pasta");
    await user.click(within(card).getByRole("checkbox", { name: /Renomear o assunto/ }));

    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    const refusedBox = await within(card).findByRole("checkbox", { name: /Implantação do Atlas/ });
    await waitFor(() => expect(refusedBox).toBeDisabled());
    expect(within(card).getByRole("checkbox", { name: /Chamados de produção/ })).toBeEnabled();
  });
});

describe("refusing a suggestion", () => {
  it("Given a pending suggestion, When the owner presses Recusar, Then it is refused, nothing changes and the card says so (AC-O-47)", async () => {
    const { user, state, fake } = await openProposals();
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("button", { name: "Recusar" }));

    expect(await within(card).findByText("Recusada. Nada mudou.")).toBeInTheDocument();
    expect(state.rejected).toEqual(["p1"]);
    expect(within(card).getByText("Recusada", { selector: ".badge" })).toBeInTheDocument();
    expect(within(card).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(fake.calls.some((c) => c.url.pathname === "/api/organize/batch")).toBe(false);
  });

  it("Given decided suggestions, When the owner opens Já decididas, Then the applied one links to what changed and the refused one says so", async () => {
    const applied = {
      ...makeProposal({ id: "p5", steps: mergeSteps, title: "Já aplicada" }),
      state: "applied" as const,
      decidedAt: Date.now() - 1000,
      appliedBatchId: "b-proposal",
    };
    const rejected = {
      ...makeProposal({ id: "p6", steps: mergeSteps, title: "Já recusada" }),
      state: "rejected" as const,
      decidedAt: Date.now() - 5000,
    };
    const { user } = await openProposals([applied, rejected]);

    await user.click(screen.getByRole("button", { name: "Já decididas" }));

    const appliedCard = await screen.findByRole("listitem", { name: "Já aplicada" });
    expect(within(appliedCard).getByText("Aplicada", { selector: ".badge" })).toBeInTheDocument();
    expect(within(appliedCard).getByRole("button", { name: "Ver o que mudou" })).toBeInTheDocument();
    const rejectedCard = screen.getByRole("listitem", { name: "Já recusada" });
    expect(within(rejectedCard).getByText("Recusada. Nada mudou.")).toBeInTheDocument();
    expect(within(appliedCard).queryByRole("button", { name: "Aplicar" })).not.toBeInTheDocument();
  });
});

describe("what an applied suggestion shows (steps that did not run)", () => {
  const renameStep = /Renomear o assunto “Viagem de fim de ano”/;

  it("Given one step left out, When the owner applies, Then the card marks that step Não aplicado and counts only what ran", async () => {
    const { user } = await openProposals();
    const card = await cardOf("Juntar os chamados em uma pasta");
    await user.click(within(card).getByRole("checkbox", { name: renameStep }));
    await user.click(within(card).getByRole("button", { name: "Aplicar" }));

    expect(await within(card).findByText(/Aplicada com 3 passos\./)).toBeInTheDocument();
    const notApplied = within(card).getAllByText("Não aplicado", { selector: ".badge" });
    expect(notApplied).toHaveLength(1);
    expect(notApplied[0]?.closest("li")).toHaveTextContent(renameStep);
  });

  it("Given an applied suggestion stored with the steps left out, When listed, Then only those steps are marked and the count is what ran", async () => {
    const applied = {
      ...makeProposal({ id: "p7", steps: reorganizeSteps, title: "Aplicada em parte" }),
      state: "applied" as const,
      decidedAt: Date.now() - 1000,
      appliedBatchId: "b-proposal",
      skippedSteps: [2, 3],
    };
    const { user } = await openProposals([applied]);

    await user.click(screen.getByRole("button", { name: "Já decididas" }));

    const decided = await screen.findByRole("listitem", { name: "Aplicada em parte" });
    expect(within(decided).getByText(/Aplicada com 2 passos\./)).toBeInTheDocument();
    const steps = within(decided).getAllByRole("listitem");
    expect(steps.map((step) => within(step).queryByText("Não aplicado") !== null)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it("Given an applied suggestion with every step run, When listed, Then no step is marked", async () => {
    const applied = {
      ...makeProposal({ id: "p8", steps: mergeSteps, title: "Aplicada inteira" }),
      state: "applied" as const,
      decidedAt: Date.now() - 1000,
      appliedBatchId: "b-proposal",
      skippedSteps: [],
    };
    const { user } = await openProposals([applied]);

    await user.click(screen.getByRole("button", { name: "Já decididas" }));

    const decided = await screen.findByRole("listitem", { name: "Aplicada inteira" });
    expect(within(decided).getByText(/Aplicada com 3 passos\./)).toBeInTheDocument();
    expect(within(decided).queryByText("Não aplicado")).not.toBeInTheDocument();
  });
});

describe("when the write fails", () => {
  it.each([
    ["locked", 409, { targetKind: "subject", targetId: "s-trip" }, "Está travado: só você pode alterar."],
    [
      "rate_limited",
      429,
      { limit: 60, windowSec: 3600, retryAfterSec: 9 },
      "Muitas alterações em pouco tempo. Tente de novo em instantes.",
    ],
    [
      "version_conflict",
      409,
      { targetKind: "subject", targetId: "s-trip", expectedVersion: 1, currentVersion: 2 },
      "Isto mudou enquanto você editava. A tela foi atualizada; confira e tente de novo.",
    ],
  ])(
    "Given the apply is refused with %s, When Aplicar is pressed, Then an alert tells why in plain words and the card stays open",
    async (code, status, details, message) => {
      const { user } = await openProposals([reorganize], {
        "POST /api/proposals/:id/apply": () => ({ status, json: { error: { code, message: "x", details } } }),
      });
      const card = await cardOf("Juntar os chamados em uma pasta");

      await user.click(within(card).getByRole("button", { name: "Aplicar" }));

      expect(await within(card).findByRole("alert")).toHaveTextContent(message);
      expect(within(card).getByRole("button", { name: "Aplicar" })).toBeEnabled();
      expect(card.textContent).not.toMatch(/rate_limited|version_conflict|locked\b/);
    },
  );

  it("Given the connection fails, When Recusar is pressed, Then an alert says the panel could not be reached", async () => {
    const { user } = await openProposals([reorganize], {
      "POST /api/proposals/:id/reject": () => {
        throw new TypeError("network down");
      },
    });
    const card = await cardOf("Juntar os chamados em uma pasta");

    await user.click(within(card).getByRole("button", { name: "Recusar" }));

    expect(await within(card).findByRole("alert")).toHaveTextContent("Não foi possível falar com o painel.");
  });
});

describe("knowing a suggestion arrived", () => {
  it("Given suggestions waiting, When the screen opens on the list, Then a discreet link in the top bar shows how many", async () => {
    const { server } = proposalsServer([reorganize, mergeProposal]);
    renderApp(createFakeFetch(server.routes));

    const link = await screen.findByRole("link", { name: "Sugestões do assistente esperando você: 2" });

    expect(link).toHaveAttribute("href", "#/sugestoes");
  });

  it("Given no suggestion waits, When the screen opens on the list, Then there is no link", async () => {
    const { server } = proposalsServer([]);
    renderApp(createFakeFetch(server.routes));
    await screen.findByText("Reforma da cozinha");

    expect(screen.queryByRole("link", { name: /Sugestões/ })).not.toBeInTheDocument();
  });

  it("Given the screen is open, When the assistant makes a suggestion, Then a notice says so, the link counts it and Ver goes to the suggestions", async () => {
    const { server, state } = proposalsServer([]);
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());

    state.proposals = [reorganize];
    act(() => FakeEventSource.last().emitChange({ type: "proposal", proposalId: "p1" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText(
        "O assistente tem uma sugestão para você: “Juntar os chamados em uma pasta”",
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: "Sugestões do assistente esperando você: 1" }),
    ).toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "Ver" }));
    expect(window.location.hash).toBe("#/sugestoes");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Sugestões do assistente" }),
    ).toBeInTheDocument();
  });

  it("Given the same notice twice, When handled, Then one notice shows", async () => {
    const { server, state } = proposalsServer([]);
    renderApp(createFakeFetch(server.routes));
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    state.proposals = [reorganize];

    act(() => FakeEventSource.last().emitChange({ type: "proposal", proposalId: "p1" }));
    await screen.findByText(/O assistente tem uma sugestão/);
    act(() => FakeEventSource.last().emitChange({ type: "proposal", proposalId: "p1" }));

    await waitFor(() => expect(screen.getAllByText(/O assistente tem uma sugestão/)).toHaveLength(1));
  });

  it("Given a suggestion that was already decided, When its notice arrives, Then no notice shows and the list reads again", async () => {
    const decided = { ...reorganize, state: "rejected" as const, decidedAt: Date.now() };
    const { server } = proposalsServer([decided]);
    const fake = createFakeFetch(server.routes);
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    const reads = fake.count("GET /api/proposals");

    act(() => FakeEventSource.last().emitChange({ type: "proposal", proposalId: "p1" }));

    await waitFor(() => expect(fake.count("GET /api/proposals")).toBeGreaterThan(reads));
    expect(screen.queryByText(/O assistente tem uma sugestão/)).not.toBeInTheDocument();
  });

  it("Given the owner reads the suggestions, When the assistant adds one, Then the list updates without a reload", async () => {
    const { server, state } = proposalsServer([reorganize]);
    renderApp(createFakeFetch(server.routes), "#/sugestoes");
    await cardOf("Juntar os chamados em uma pasta");
    act(() => FakeEventSource.last().open());

    state.proposals = [reorganize, mergeProposal];
    act(() => FakeEventSource.last().emitChange({ type: "proposal", proposalId: "p2" }));

    expect(await screen.findByRole("listitem", { name: "Mesclar a reforma na viagem" })).toBeInTheDocument();
  });
});

describe("reaching the suggestions by keyboard", () => {
  it("Given the card, Then every control has a name and the steps are real checkboxes", async () => {
    await openProposals();
    const card = await cardOf("Juntar os chamados em uma pasta");

    for (const control of within(card).getAllByRole("button")) expect(control).toHaveAccessibleName();
    for (const box of within(card).getAllByRole("checkbox")) expect(box).toHaveAccessibleName();
  });
});
