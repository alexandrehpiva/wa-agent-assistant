import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeFetch, FakeEventSource, json, makeEvent, makeSubject } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects } from "../groups/fixtures.js";
import {
  answerFor,
  type BatchCall,
  batchCalls,
  destination,
  mergeServer,
  source,
  sourceEvents,
  toolsOf,
} from "./fixtures.js";

type Setup = Parameters<typeof mergeServer>[0];

async function openMerge(setup?: Setup) {
  const { server, batches } = mergeServer(setup);
  const fake = createFakeFetch(server.routes);
  const view = renderApp(fake);
  await view.user.click(await screen.findByRole("button", { name: `Ações de ${source.title}` }));
  await view.user.click(screen.getByRole("menuitem", { name: "Mesclar com outro assunto" }));
  const dialog = await screen.findByRole("dialog", { name: `Mesclar “${source.title}” com outro assunto` });
  return { ...view, fake, server, batches, dialog };
}

async function choose(view: Awaited<ReturnType<typeof openMerge>>, title: string = destination.title) {
  await view.user.click(within(view.dialog).getByRole("button", { name: new RegExp(title) }));
  return screen.findByRole("dialog", { name: `Mesclar “${source.title}” em “${title}”` });
}

afterEach(() => vi.useRealTimers());

describe("choosing what to merge into", () => {
  it("Given a live subject, When the owner opens its menu, Then Mesclar com outro assunto is offered", async () => {
    const { dialog } = await openMerge();

    expect(
      within(dialog).getByText(/Tudo o que está em “Reforma da cozinha” passa para ele/),
    ).toBeInTheDocument();
  });

  it("Given subjects open, closed and already merged, When the destinations are listed, Then only the other live ones show", async () => {
    const merged = makeSubject({
      id: "s-gone",
      title: "Assunto antigo",
      state: "merged",
      mergedInto: "s-trip",
    });
    const closed = makeSubject({ id: "s-done", title: "Compra do sofá", state: "closed" });
    const { dialog } = await openMerge({ subjects: [...allSubjects, merged, closed] });

    const list = within(dialog).getByRole("region", { name: "Assuntos para continuar" });
    await waitFor(() =>
      expect(within(list).getByRole("button", { name: /Compra do sofá/ })).toBeInTheDocument(),
    );
    expect(within(list).getByRole("button", { name: /Viagem de fim de ano/ })).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: /Contrato do apartamento/ })).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /Reforma da cozinha/ })).not.toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /Assunto antigo/ })).not.toBeInTheDocument();
    expect(within(list).getByText("Encerrado")).toBeInTheDocument();
  });

  it("Given a search text, When the owner types it, Then the list narrows and says so when nothing matches", async () => {
    const view = await openMerge();
    const search = within(view.dialog).getByLabelText("Buscar assunto");

    await view.user.type(search, "viagem");
    expect(
      within(view.dialog).queryByRole("button", { name: /Contrato do apartamento/ }),
    ).not.toBeInTheDocument();
    expect(within(view.dialog).getByRole("button", { name: /Viagem de fim de ano/ })).toBeInTheDocument();

    await view.user.clear(search);
    await view.user.type(search, "zzz");
    expect(within(view.dialog).getByText("Nenhum assunto com esse nome.")).toBeInTheDocument();
  });

  it("Given a locked destination, When listed, Then it shows as travado and the owner may still choose it", async () => {
    const locked = makeSubject({ ...destination, locked: true });
    const view = await openMerge({
      subjects: allSubjects.map((s) => (s.id === destination.id ? locked : s)),
    });

    const preview = await choose(view);

    expect(within(preview).getByText(/Um dos assuntos está travado para o assistente/)).toBeInTheDocument();
  });

  it("Given the choice, When the owner presses Escape, Then the window closes and nothing was written", async () => {
    const view = await openMerge();

    await view.user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(batchCalls(view.fake, false)).toHaveLength(0);
  });
});

describe("merging from the subject page", () => {
  it("Given a subject open on its own page, When the owner opens its menu, Then Mesclar com outro assunto is offered there too", async () => {
    const { server } = mergeServer();
    server.routes["GET /api/events"] = () => json({ events: [] });
    const { user } = renderApp(createFakeFetch(server.routes), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Mais ações do assunto" }));
    await user.click(screen.getByRole("menuitem", { name: "Mesclar com outro assunto" }));

    expect(
      await screen.findByRole("dialog", { name: /Mesclar “Reforma da cozinha” com outro assunto/ }),
    ).toBeInTheDocument();
  });
});

describe("the preview before merging", () => {
  it("Given a destination, When chosen, Then a dry run of events, session and redirect is asked and the screen says what will change", async () => {
    const view = await openMerge();

    const preview = await choose(view);

    expect(
      await within(preview).findByText("4 mensagens passam para “Viagem de fim de ano”."),
    ).toBeInTheDocument();
    expect(within(preview).getByText("2 pendências em aberto vão junto.")).toBeInTheDocument();
    expect(
      within(preview).getByText("1 sessão de trabalho passa a ficar ligada a “Viagem de fim de ano”."),
    ).toBeInTheDocument();
    expect(
      within(preview).getByText(
        "“Reforma da cozinha” deixa de ser um assunto e vira um atalho: quem abrir o link dele vai para “Viagem de fim de ano”.",
      ),
    ).toBeInTheDocument();
    expect(
      await within(preview).findByText(
        "Depois, “Viagem de fim de ano” fica com 5 mensagens e 2 pendências em aberto.",
      ),
    ).toBeInTheDocument();
    const [dryRun] = batchCalls(view.fake, true);
    expect(toolsOf(dryRun)).toEqual(["events_move", "session_link", "subject_redirect"]);
    expect(batchCalls(view.fake, false)).toHaveLength(0);
  });

  it("Given the preview, Then no word of the inside shows (lote, dryRun, ator, proposta de ferramenta)", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    expect(preview.textContent).not.toMatch(/lote|dryRun|dry run|ator\b|batch|proposta de ferramenta/i);
  });

  it("Given the events of the source, When the preview shows, Then each one has a checkbox with its own name, all checked", async () => {
    const view = await openMerge();
    const preview = await choose(view);

    const boxes = await within(preview).findAllByRole("checkbox");

    expect(boxes).toHaveLength(sourceEvents.length);
    for (const box of boxes) expect(box).toBeChecked();
    expect(
      within(preview).getByRole("checkbox", { name: /O marceneiro mandou o orçamento/ }),
    ).toBeInTheDocument();
  });

  it("Given two events unchecked, When the preview is asked again, Then the rest moves, the source stays and the screen says so (AC-O-49)", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    await view.user.click(within(preview).getByRole("checkbox", { name: /O marceneiro mandou o orçamento/ }));
    await view.user.click(within(preview).getByRole("checkbox", { name: /Anotação sobre a cor/ }));

    expect(
      await within(preview).findByText(
        "2 mensagens ficam em “Reforma da cozinha”. Por isso “Reforma da cozinha” continua existindo e não vira um atalho.",
      ),
    ).toBeInTheDocument();
    expect(within(preview).getByText("2 mensagens passam para “Viagem de fim de ano”.")).toBeInTheDocument();
    expect(
      within(preview).getByText("As sessões de trabalho continuam ligadas a “Reforma da cozinha”."),
    ).toBeInTheDocument();
    expect(within(preview).queryByText(/vira um atalho: quem abrir/)).not.toBeInTheDocument();
    await waitFor(() => {
      const last = batchCalls(view.fake, true).at(-1)?.body as BatchCall;
      expect(last.steps).toEqual([
        { tool: "events_move", input: { eventIds: ["e2", "e3"], toSubjectId: destination.id } },
      ]);
    });
  });

  it("Given Marcar todas and Desmarcar todas, When used, Then every event follows", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    await view.user.click(within(preview).getByRole("button", { name: "Desmarcar todas" }));
    for (const box of within(preview).getAllByRole("checkbox")) expect(box).not.toBeChecked();
    expect(within(preview).getByText("Nenhuma mensagem marcada: não há o que aplicar.")).toBeInTheDocument();
    expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeDisabled();

    await view.user.click(within(preview).getByRole("button", { name: "Marcar todas" }));
    for (const box of within(preview).getAllByRole("checkbox")) expect(box).toBeChecked();
  });

  it("Given a new final status, When typed, Then the preview asks for the edit of the destination status", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    const field = within(preview).getByLabelText("Situação de “Viagem de fim de ano” depois de mesclar");
    await view.user.clear(field);
    await view.user.type(field, "Voos e hotel decididos.");

    await waitFor(() => {
      const last = batchCalls(view.fake, true).at(-1)?.body as BatchCall;
      expect(last.steps.map((step) => step.tool)).toContain("subject_edit");
      expect(last.steps.find((step) => step.tool === "subject_edit")?.input).toEqual({
        subjectId: destination.id,
        field: "status",
        value: "Voos e hotel decididos.",
      });
    });
  });

  it("Given a source without events, When the preview shows, Then it says no message moves and the redirect is still offered", async () => {
    const view = await openMerge({ events: [] });
    const preview = await choose(view);

    expect(
      await within(preview).findByText("Nenhuma mensagem passa para “Viagem de fim de ano”."),
    ).toBeInTheDocument();
    expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeEnabled();
  });

  it("Given a locked source, When the preview shows, Then the owner is told the assistant cannot change it but they can", async () => {
    const lockedSource = makeSubject({ ...source, locked: true });
    const view = await openMerge({
      subjects: allSubjects.map((s) => (s.id === source.id ? lockedSource : s)),
    });
    const preview = await choose(view);

    expect(
      await within(preview).findByText(
        "Um dos assuntos está travado para o assistente. Você pode mesclar mesmo assim.",
      ),
    ).toBeInTheDocument();
  });

  it("Given the owner changes their mind, When Escolher outro assunto is pressed, Then the list of destinations returns", async () => {
    const view = await openMerge();
    const preview = await choose(view);

    await view.user.click(within(preview).getByRole("button", { name: "Escolher outro assunto" }));

    expect(await screen.findByRole("dialog", { name: /com outro assunto/ })).toBeInTheDocument();
  });
});

describe("applying the merge", () => {
  it("Given the preview, When the owner presses Aplicar, Then the same steps are applied and an undo notice names the merge (AC-O-49)", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const [applied] = batchCalls(view.fake, false);
    expect(toolsOf(applied)).toEqual(["events_move", "session_link", "subject_redirect"]);
    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText("Você mesclou “Reforma da cozinha” em “Viagem de fim de ano”"),
    ).toBeInTheDocument();
    expect(within(region).getByRole("button", { name: "Desfazer" })).toBeInTheDocument();
  });

  it("Given the undo notice, When the owner presses Desfazer, Then the whole merge is undone at once", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);
    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));
    const region = screen.getByRole("status", { name: "Avisos" });

    await view.user.click(await within(region).findByRole("button", { name: "Desfazer" }));

    expect(await within(region).findByText("Alteração desfeita.")).toBeInTheDocument();
    const undo = view.fake.calls.find(
      (call) => call.url.pathname === "/api/organize/undo" && !(call.body as { dryRun?: boolean }).dryRun,
    );
    expect(undo?.body).toEqual({ batchId: "b-merge" });
  });

  it("Given the real notice of the stream arrives after the screen published its own, When both come, Then one undo notice shows", async () => {
    const view = await openMerge();
    act(() => FakeEventSource.last().open());
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);
    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));
    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/Você mesclou/);

    act(() => FakeEventSource.last().emitChange({ type: "organize", batchId: "b-merge" }));

    await waitFor(() => expect(within(region).getAllByRole("button", { name: "Desfazer" })).toHaveLength(1));
  });

  it("Given events left out, When the owner applies, Then no redirect is sent and the screen says the source goes on", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);
    await view.user.click(within(preview).getByRole("checkbox", { name: /Medidas conferidas/ }));
    await within(preview).findByText(/continua existindo e não vira um atalho/);
    await waitFor(() => expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeEnabled());

    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

    await waitFor(() => expect(batchCalls(view.fake, false)).toHaveLength(1));
    const [applied] = batchCalls(view.fake, false);
    expect(toolsOf(applied)).toEqual(["events_move"]);
    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText(
        "As mensagens foram para “Viagem de fim de ano”. “Reforma da cozinha” continua existindo porque ficaram mensagens nele.",
      ),
    ).toBeInTheDocument();
  });

  it("Given a locked source, When the merge is applied, Then the owner is told they changed something locked", async () => {
    const lockedSource = makeSubject({ ...source, locked: true });
    const view = await openMerge({
      subjects: allSubjects.map((s) => (s.id === source.id ? lockedSource : s)),
    });
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText("Você alterou algo que está travado para o assistente."),
    ).toBeInTheDocument();
  });

  it("Given the apply is in flight, When the owner looks at the buttons, Then none can be pressed twice", async () => {
    let release: (reply: ReturnType<typeof json>) => void = () => undefined;
    const view = await openMerge({
      answer: (body) =>
        body.dryRun
          ? json(answerFor(body))
          : (new Promise((resolve) => {
              release = resolve;
            }) as never),
    });
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

    expect(within(preview).getByRole("button", { name: "Aplicando" })).toBeDisabled();
    expect(within(preview).getByRole("button", { name: "Cancelar" })).toBeDisabled();
    release(json(answerFor({ dryRun: false, steps: [] })));
  });
});

describe("when the server refuses", () => {
  it("Given a preview that refuses the redirect, When it shows, Then the reason is in plain words and Aplicar stays off", async () => {
    const view = await openMerge({
      answer: (body) => {
        const base = answerFor(body);
        if (!body.dryRun) return json(base);
        return json({
          ...base,
          ok: false,
          steps: base.steps.map((step) =>
            step.tool === "subject_redirect"
              ? {
                  ...step,
                  status: "refused",
                  error: { code: "rule_violation", details: { rule: "destination_invalid" } },
                }
              : step,
          ),
        });
      },
    });
    const preview = await choose(view);

    expect(await within(preview).findByText("Ainda não dá para mesclar:")).toBeInTheDocument();
    expect(within(preview).getByText("O destino escolhido não serve para a mesclagem.")).toBeInTheDocument();
    expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeDisabled();
    expect(preview.textContent).not.toMatch(/rule_violation|destination_invalid/);
  });

  it("Given a preview that cannot be read, When the server fails, Then an alert offers to try again and the second try works", async () => {
    let failing = true;
    const view = await openMerge({
      answer: (body) =>
        failing && body.dryRun
          ? { status: 500, json: { error: { code: "internal", message: "x" } } }
          : json(answerFor(body)),
    });
    const preview = await choose(view);

    const alert = await within(preview).findByRole("alert");
    expect(alert).toHaveTextContent("Não foi possível conferir o que vai mudar.");
    failing = false;
    await view.user.click(within(alert).getByRole("button", { name: "Tentar de novo" }));

    expect(await within(preview).findByText(/Depois, “Viagem de fim de ano”/)).toBeInTheDocument();
  });

  it.each([
    ["locked", { targetKind: "subject", targetId: "s-trip" }, "Está travado: só você pode alterar."],
    [
      "rate_limited",
      { limit: 60, windowSec: 3600, retryAfterSec: 30 },
      "Muitas alterações em pouco tempo. Tente de novo em instantes.",
    ],
    [
      "version_conflict",
      { targetKind: "subject", targetId: "s-trip", expectedVersion: 1, currentVersion: 2 },
      "Isto mudou enquanto você editava. A tela foi atualizada; confira e tente de novo.",
    ],
  ])(
    "Given the apply is refused with %s, When the owner presses Aplicar, Then an alert tells why and nothing closes",
    async (code, details, message) => {
      const view = await openMerge({
        answer: (body) =>
          body.dryRun
            ? json(answerFor(body))
            : {
                status: code === "rate_limited" ? 429 : 409,
                json: { error: { code, message: "x", details } },
              },
      });
      const preview = await choose(view);
      await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

      await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

      expect(await within(preview).findByRole("alert")).toHaveTextContent(message);
      expect(screen.getByRole("dialog", { name: /Mesclar “Reforma da cozinha” em/ })).toBeInTheDocument();
    },
  );

  it("Given a message arrived while the owner was looking, When the apply is refused as not empty, Then the messages are read again and the new one is checked", async () => {
    const view = await openMerge({
      answer: (body) =>
        body.dryRun
          ? json(answerFor(body))
          : json(
              { error: { code: "rule_violation", message: "x", details: { rule: "tombstone_not_empty" } } },
              409,
            ),
    });
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);
    const readsBefore = view.fake.count("GET /api/events");
    view.fake.setRoute("GET /api/events", ({ url }) =>
      json({
        events:
          url.searchParams.get("subjectId") === source.id
            ? [makeEvent({ id: "e5", summary: "Chegou uma mensagem nova", at: Date.now() }), ...sourceEvents]
            : [],
      }),
    );

    await view.user.click(within(preview).getByRole("button", { name: "Aplicar" }));

    expect(await within(preview).findByRole("alert")).toHaveTextContent(
      "O assunto ainda tem mensagens e não pode virar atalho.",
    );
    expect(await within(preview).findByRole("checkbox", { name: /Chegou uma mensagem nova/ })).toBeChecked();
    expect(view.fake.count("GET /api/events")).toBeGreaterThan(readsBefore);
  });

  it("Given the events of the source cannot be read, When the window opens, Then an alert offers to try again", async () => {
    const view = await openMerge();
    view.fake.setRoute("GET /api/events", () => ({
      status: 500,
      json: { error: { code: "internal", message: "x" } },
    }));
    const preview = await choose(view);

    expect(await within(preview).findByRole("alert")).toHaveTextContent(
      "Não foi possível carregar as mensagens deste assunto.",
    );
    expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeDisabled();
  });

  it("Given a source with more messages than one merge can carry, When the preview opens, Then it says so and offers nothing to apply", async () => {
    const view = await openMerge();
    let page = 0;
    view.fake.setRoute("GET /api/events", ({ url }) => {
      if (url.searchParams.get("subjectId") !== source.id) return json({ events: [] });
      page += 1;
      return json({
        events: Array.from({ length: 200 }, (_, index) =>
          makeEvent({ id: `big-${page}-${index}`, summary: "Mensagem", at: 1_000_000 - page * 1000 - index }),
        ),
      });
    });
    const preview = await choose(view);

    expect(await within(preview).findByRole("alert")).toHaveTextContent(
      "Há mensagens demais para mesclar de uma vez.",
    );
    expect(within(preview).getByRole("button", { name: "Aplicar" })).toBeDisabled();
    expect(batchCalls(view.fake, true)).toHaveLength(0);
  });
});

describe("reaching every part of the merge by keyboard", () => {
  it("Given the preview, When the owner tabs through it, Then every control is a named button, checkbox or field", async () => {
    const view = await openMerge();
    const preview = await choose(view);
    await within(preview).findByText(/Depois, “Viagem de fim de ano”/);

    const controls = within(preview).getAllByRole("button");
    for (const control of controls) expect(control).toHaveAccessibleName();
    for (const box of within(preview).getAllByRole("checkbox")) expect(box).toHaveAccessibleName();
    expect(within(preview).getByRole("textbox")).toHaveAccessibleName();
  });
});
