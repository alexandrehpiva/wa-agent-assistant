import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { json } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { settingsFetch, settingsResponse, settingsRoutes, withValue } from "../../test/settings-fakes.js";

const RUNS = "assistant.limits.runsPerHour";
const DAILY = "assistant.limits.dailyBudgetUsd";
const STEPS = "panel.organizeStepsPerHour";
const TOAST = "panel.undoToastSeconds";
const CODE = "482913";

describe("opening Settings", () => {
  it("Given the panel, When the owner taps the gear, Then the sections of today's registry are listed, the chat and files one included", async () => {
    const { user } = renderApp(settingsFetch());

    await user.click(await screen.findByRole("link", { name: "Configurações" }));

    const nav = await screen.findByRole("navigation", { name: "Seções das configurações" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Limites",
      "Conversa",
      "Chat e arquivos",
      "Organização",
      "Alertas",
      "Só leitura",
      "Histórico",
    ]);
    expect(window.location.hash).toBe("#/configuracoes");
  });

  it("Given Settings is open, When the section is not chosen, Then the first section shows and the message box is gone", async () => {
    renderApp(settingsFetch(), "#/configuracoes");

    expect(await screen.findByRole("heading", { name: "Limites" })).toBeInTheDocument();
    expect(screen.queryByLabelText(/Mensagem ao assistente/)).not.toBeInTheDocument();
  });

  it("Given the assistant is down, When Settings opens, Then it says so instead of showing stale values", async () => {
    const routes = settingsRoutes();
    routes["GET /api/settings"] = () => json({ error: { code: "daemon_unavailable", message: "x" } }, 503);
    renderApp(settingsFetch(routes), "#/configuracoes");

    expect(await screen.findByRole("alert")).toHaveTextContent("O assistente não respondeu");
  });
});

describe("one setting", () => {
  it("Given turns per hour, When its section opens, Then it shows the current value, the default, the range, the rule and the reset", async () => {
    renderApp(settingsFetch(), "#/configuracoes/limits");

    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });
    const row = field.closest("li") as HTMLElement;
    expect(field).toHaveValue("20");
    expect(within(row).getByText("Agora: 20 por hora")).toBeInTheDocument();
    expect(within(row).getByText("Padrão: 20 por hora")).toBeInTheDocument();
    expect(within(row).getByText("Faixa: 1 a 10.000 por hora")).toBeInTheDocument();
    expect(within(row).getByText("aumentar pede o código")).toBeInTheDocument();
    expect(within(row).getByText("Vale na hora")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Voltar ao padrão: Turnos por hora" })).toBeDisabled();
  });

  it("Given a limit that can be turned off and is off, Then the field is empty and disabled with Desligado checked", async () => {
    renderApp(settingsFetch(), "#/configuracoes/limits");

    const field = await screen.findByRole("textbox", { name: "Limite diário em dólar: novo valor" });
    const row = field.closest("li") as HTMLElement;
    expect(field).toBeDisabled();
    expect(within(row).getByRole("checkbox", { name: "Limite diário em dólar: desligado" })).toBeChecked();
    expect(within(row).getByText("Padrão: desligado")).toBeInTheDocument();
    expect(within(row).getByText("Faixa: US$ 1 a 500, ou desligado")).toBeInTheDocument();
  });

  it("Given a value outside the range, When it is typed, Then the field says so and Salvar stays off", async () => {
    const { user } = renderApp(settingsFetch(), "#/configuracoes/limits");
    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });

    await user.clear(field);
    await user.type(field, "10500");

    expect(await screen.findByText("Use um valor de 1 a 10.000 por hora.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
  });

  it("Given a setting that cannot be turned off, When the owner clears the field, Then it asks for a number", async () => {
    const { user } = renderApp(settingsFetch(), "#/configuracoes/limits");
    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });

    await user.clear(field);

    expect(await screen.findByText("Escreva um número.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
  });
});

describe("a setting that is a switch", () => {
  const SUMMARY = "assistant.continuity.inWhatsapp";

  it("Given the WhatsApp summary switch, When its section opens, Then it shows a checked box and says on or off in words, never 1 or 0", async () => {
    renderApp(settingsFetch(), "#/configuracoes/conversation");

    const box = await screen.findByRole("checkbox", { name: /Resumo também no WhatsApp/ });
    const row = box.closest("li") as HTMLElement;
    expect(box).toBeChecked();
    expect(within(row).getByText("Agora: Ligado")).toBeInTheDocument();
    expect(within(row).getByText("Padrão: Ligado")).toBeInTheDocument();
    expect(within(row).getByText("Faixa: ligado ou desligado")).toBeInTheDocument();
    expect(within(row).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("Given the switch on, When the owner unchecks it and saves, Then 0 is sent and no code is asked", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [SUMMARY], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/conversation");

    const box = (await screen.findByText("Resumo também no WhatsApp")).closest("li") as HTMLElement;
    await user.click(within(box).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(fake.calls.some((entry) => entry.method === "PATCH")).toBe(true));
    expect(fake.calls.find((entry) => entry.method === "PATCH")?.body).toEqual({
      expectedVersion: "rev-1",
      changes: { [SUMMARY]: 0 },
    });
  });
});

describe("saving what tightens", () => {
  it("Given turns per hour at 20, When the owner types 10 and saves, Then the request carries the version read and the screen says it saved", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [RUNS], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");
    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });

    await user.clear(field);
    await user.type(field, "10");
    expect(screen.getByText("1 ajuste para salvar")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByText("Ajustes salvos.")).toBeInTheDocument();
    const call = fake.calls.find((entry) => entry.method === "PATCH");
    expect(call?.url.pathname).toBe("/api/settings/assistant");
    expect(call?.body).toEqual({ expectedVersion: "rev-1", changes: { [RUNS]: 10 } });
    expect(screen.queryByRole("form", { name: "Confirmar com o autenticador" })).not.toBeInTheDocument();
  });

  it("Given a changed value, When the owner taps Voltar ao padrão and saves, Then null (the default) is sent", async () => {
    const routes = settingsRoutes(withValue(settingsResponse(), RUNS, 5));
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");

    await user.click(await screen.findByRole("button", { name: "Voltar ao padrão: Turnos por hora" }));
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(fake.calls.some((entry) => entry.method === "PATCH")).toBe(true));
    expect(fake.calls.find((entry) => entry.method === "PATCH")?.body).toEqual({
      expectedVersion: "rev-1",
      changes: { [RUNS]: null },
    });
  });

  it("Given the daily limit off, When the owner unchecks Desligado and types a value, Then that value is sent", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [DAILY], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");

    await user.click(await screen.findByRole("checkbox", { name: "Limite diário em dólar: desligado" }));
    const field = screen.getByRole("textbox", { name: "Limite diário em dólar: novo valor" });
    await user.clear(field);
    await user.type(field, "7,5");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(fake.calls.some((entry) => entry.method === "PATCH")).toBe(true));
    expect(fake.calls.find((entry) => entry.method === "PATCH")?.body).toEqual({
      expectedVersion: "rev-1",
      changes: { [DAILY]: 7.5 },
    });
  });

  it('Given a limit with a value, When the owner checks Desligado, Then "off" is sent and the field is disabled', async () => {
    const routes = settingsRoutes(withValue(settingsResponse(), DAILY, 5));
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");

    await user.click(await screen.findByRole("checkbox", { name: "Limite diário em dólar: desligado" }));
    expect(screen.getByText("vai pedir o código")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(fake.calls.some((entry) => entry.method === "PATCH")).toBe(true));
    expect(fake.calls.find((entry) => entry.method === "PATCH")?.body).toEqual({
      expectedVersion: "rev-1",
      changes: { [DAILY]: "off" },
    });
  });

  it("Given the settings changed meanwhile, When the owner saves, Then the screen explains and reloads the values", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/assistant"] = () =>
      json({ error: { code: "version_conflict", message: "x", details: { currentVersion: "rev-2" } } }, 409);
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");
    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });

    await user.clear(field);
    await user.type(field, "10");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByText(/Os ajustes mudaram desde que você abriu a tela/)).toBeInTheDocument();
    await waitFor(() => expect(fake.count("GET /api/settings")).toBeGreaterThan(1));
  });
});

describe("the panel's own settings", () => {
  it("Given the organization section, When the owner changes the steps per hour, Then the panel route is used and no code card appears", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/panel"] = () => json({ applied: [STEPS], version: 1 });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/organization");
    const field = await screen.findByRole("textbox", { name: "Passos de organização por hora: novo valor" });

    expect(screen.getAllByText("mudar é livre")).toHaveLength(2);
    await user.clear(field);
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByText("Ajustes salvos.")).toBeInTheDocument();
    const call = fake.calls.find((entry) => entry.method === "PATCH");
    expect(call?.url.pathname).toBe("/api/settings/panel");
    expect(call?.body).toEqual({ expectedVersion: 0, changes: { [STEPS]: 0 } });
    expect(fake.calls.some((entry) => entry.url.pathname.includes("/assistant"))).toBe(false);
  });

  it("Given the notice time saved in Settings, When the owner saves a new one, Then the screen reads the panel's value again so it applies at once (D1)", async () => {
    let saved = 10;
    const routes = settingsRoutes();
    routes["GET /api/settings/panel"] = () => json({ undoToastSeconds: saved });
    routes["PATCH /api/settings/panel"] = () => {
      saved = 25;
      return json({ applied: [TOAST], version: 1 });
    };
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/organization");
    const field = await screen.findByRole("textbox", { name: "Tempo do aviso para desfazer: novo valor" });
    const readsBefore = fake.count("GET /api/settings/panel");

    await user.clear(field);
    await user.type(field, "25");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    expect(await screen.findByText("Ajustes salvos.")).toBeInTheDocument();
    await waitFor(() => expect(fake.count("GET /api/settings/panel")).toBeGreaterThan(readsBefore));
  });

  it("Given changes to both owners, When the owner saves, Then each goes to its own route", async () => {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/panel"] = () => json({ applied: [STEPS], version: 1 });
    routes["PATCH /api/settings/assistant"] = () => json({ applied: [RUNS], pending: null });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/limits");
    const runs = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });
    await user.clear(runs);
    await user.type(runs, "10");
    await user.click(await screen.findByRole("link", { name: "Organização" }));
    const steps = await screen.findByRole("textbox", { name: "Passos de organização por hora: novo valor" });
    await user.clear(steps);
    await user.type(steps, "30");

    expect(screen.getByText("2 ajustes para salvar")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(fake.calls.filter((entry) => entry.method === "PATCH")).toHaveLength(2));
    expect(
      fake.calls
        .filter((entry) => entry.method === "PATCH")
        .map((entry) => entry.url.pathname)
        .sort(),
    ).toEqual(["/api/settings/assistant", "/api/settings/panel"]);
  });
});

describe("the authenticator card", () => {
  async function hold(fake = withHeldRoutes()) {
    const view = renderApp(fake, "#/configuracoes/limits");
    const field = await screen.findByRole("textbox", { name: "Turnos por hora: novo valor" });
    await view.user.clear(field);
    await view.user.type(field, "40");
    await view.user.click(screen.getByRole("button", { name: "Salvar" }));
    const card = await screen.findByRole("form", { name: "Confirmar com o autenticador" });
    return { ...view, fake, card };
  }

  function withHeldRoutes(extra: Record<string, ReturnType<typeof settingsRoutes>[string]> = {}) {
    const routes = settingsRoutes();
    routes["PATCH /api/settings/assistant"] = () =>
      json({
        applied: [],
        pending: {
          confirmationId: "confirm-1",
          loosening: [{ key: RUNS, from: 20, to: 40 }],
          expiresAt: Date.now() + 9 * 60_000,
        },
      });
    return settingsFetch({ ...routes, ...extra });
  }

  it("Given a raise, When the owner saves, Then the card names the change in plain words and asks for the 6-digit code", async () => {
    const { card } = await hold();

    expect(within(card).getByText("Você aumentou “Turnos por hora” de 20 para 40.")).toBeInTheDocument();
    const input = within(card).getByLabelText("Código do autenticador, 6 dígitos");
    expect(input).toHaveAttribute("inputmode", "numeric");
    expect(input).toHaveAttribute("autocomplete", "one-time-code");
    expect(input).toHaveAttribute("maxlength", "6");
    expect(screen.getByText("Aguardando o código")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
  });

  it("Given the card, When the owner types letters and more than six digits, Then only six digits stay and Confirmar waits for all six", async () => {
    const { user, card } = await hold();
    const input = within(card).getByLabelText("Código do autenticador, 6 dígitos");
    const confirm = within(card).getByRole("button", { name: "Confirmar" });

    await user.type(input, "48a29");
    expect(input).toHaveValue("4829");
    expect(confirm).toBeDisabled();
    await user.type(input, "1399");
    expect(input).toHaveValue("482913");
    expect(confirm).toBeEnabled();
  });

  it("Given a right code, When it is confirmed, Then it is sent once to the confirm route, the field is cleared, and the card closes", async () => {
    const fake = withHeldRoutes({ "POST /api/settings/assistant/confirm": () => json({ applied: [RUNS] }) });
    const { user, card } = await hold(fake);

    await user.type(within(card).getByLabelText("Código do autenticador, 6 dígitos"), CODE);
    await user.click(within(card).getByRole("button", { name: "Confirmar" }));

    expect(await screen.findByText("Código aceito. Os ajustes foram aplicados.")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Confirmar com o autenticador" })).not.toBeInTheDocument();
    const carrying = fake.calls.filter((entry) => JSON.stringify(entry.body ?? "").includes(CODE));
    expect(carrying.map((entry) => `${entry.method} ${entry.url.pathname}`)).toEqual([
      "POST /api/settings/assistant/confirm",
    ]);
    expect(carrying[0]?.body).toEqual({ confirmationId: "confirm-1", code: CODE });
    expect(document.body.textContent).not.toContain(CODE);
    expect(window.location.href).not.toContain(CODE);
  });

  it("Given a wrong code, When it is refused, Then the card shows the attempts left, clears the field and stays open", async () => {
    const fake = withHeldRoutes({
      "POST /api/settings/assistant/confirm": () =>
        json({ error: { code: "gate_denied", message: "x", details: { attemptsLeft: 2 } } }, 403),
    });
    const { user, card } = await hold(fake);
    const input = within(card).getByLabelText("Código do autenticador, 6 dígitos");

    await user.type(input, CODE);
    await user.click(within(card).getByRole("button", { name: "Confirmar" }));

    expect(await within(card).findByText("Código incorreto. Restam 2 tentativas.")).toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(document.body.textContent).not.toContain(CODE);
    expect(screen.getByRole("form", { name: "Confirmar com o autenticador" })).toBeInTheDocument();
  });

  it("Given the last attempt is used, When the code is refused, Then the card says the attempts are over", async () => {
    const fake = withHeldRoutes({
      "POST /api/settings/assistant/confirm": () =>
        json({ error: { code: "gate_denied", message: "x", details: { attemptsLeft: 0 } } }, 403),
    });
    const { user, card } = await hold(fake);

    await user.type(within(card).getByLabelText("Código do autenticador, 6 dígitos"), CODE);
    await user.click(within(card).getByRole("button", { name: "Confirmar" }));

    expect(await within(card).findByText(/Acabaram as tentativas/)).toBeInTheDocument();
  });

  it("Given the gate paused, When a code is sent, Then the card says when to try again", async () => {
    const fake = withHeldRoutes({
      "POST /api/settings/assistant/confirm": () =>
        json({ error: { code: "rate_limited", message: "x", details: { retryAfterSec: 240 } } }, 429),
    });
    const { user, card } = await hold(fake);

    await user.type(within(card).getByLabelText("Código do autenticador, 6 dígitos"), CODE);
    await user.click(within(card).getByRole("button", { name: "Confirmar" }));

    expect(
      await within(card).findByText("Muitas tentativas erradas. Tente de novo em 4 min."),
    ).toBeInTheDocument();
  });

  it("Given the request expired, When the code is sent, Then the card says so and only offers to close", async () => {
    const fake = withHeldRoutes({
      "POST /api/settings/assistant/confirm": () =>
        json({ error: { code: "confirmation_expired", message: "x" } }, 410),
    });
    const { user, card } = await hold(fake);

    await user.type(within(card).getByLabelText("Código do autenticador, 6 dígitos"), CODE);
    await user.click(within(card).getByRole("button", { name: "Confirmar" }));

    expect(
      await within(card).findByText("O pedido expirou. Salve de novo para pedir outra vez."),
    ).toBeInTheDocument();
    expect(within(card).queryByLabelText("Código do autenticador, 6 dígitos")).not.toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Fechar" }));
    expect(screen.queryByRole("form", { name: "Confirmar com o autenticador" })).not.toBeInTheDocument();
  });

  it("Given the card, When the owner gives up, Then the held change is cancelled and the card closes", async () => {
    const fake = withHeldRoutes({
      "POST /api/settings/assistant/cancel": () => json({ cancelled: true }),
    });
    const { user, card } = await hold(fake);

    await user.click(within(card).getByRole("button", { name: "Desistir" }));

    await waitFor(() => expect(fake.count("POST /api/settings/assistant/cancel")).toBe(1));
    expect(fake.calls.find((entry) => entry.url.pathname.endsWith("/cancel"))?.body).toEqual({
      confirmationId: "confirm-1",
    });
    expect(screen.queryByRole("form", { name: "Confirmar com o autenticador" })).not.toBeInTheDocument();
  });

  it("Given a turn-off held for the code, Then the card says it was turned off, with what it was", async () => {
    const routes = settingsRoutes(withValue(settingsResponse(), DAILY, 5));
    routes["PATCH /api/settings/assistant"] = () =>
      json({
        applied: [],
        pending: {
          confirmationId: "c2",
          loosening: [{ key: DAILY, from: 5, to: null }],
          expiresAt: Date.now() + 60_000,
        },
      });
    const { user } = renderApp(settingsFetch(routes), "#/configuracoes/limits");

    await user.click(await screen.findByRole("checkbox", { name: "Limite diário em dólar: desligado" }));
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    const card = await screen.findByRole("form", { name: "Confirmar com o autenticador" });
    expect(
      within(card).getByText("Você desligou “Limite diário em dólar” (estava em US$ 5)."),
    ).toBeInTheDocument();
  });
});

describe("plan usage", () => {
  it("Given usage of an account, When Settings opens, Then both windows show at the top", async () => {
    const usage = {
      accounts: [
        {
          label: "Conta principal",
          fiveHourPercent: 42,
          weeklyPercent: 61,
          blocked: false,
          measuredAt: null,
        },
      ],
    };
    renderApp(settingsFetch(settingsRoutes(settingsResponse({ usage }))), "#/configuracoes");

    expect(await screen.findByText("Uso do plano")).toBeInTheDocument();
    expect(screen.getByText("Conta principal")).toBeInTheDocument();
    expect(screen.getByText("5 horas: 42% · semana: 61%")).toBeInTheDocument();
  });

  it("Given a blocked account with no measure of the week, Then it says blocked and not measured", async () => {
    const usage = {
      accounts: [
        { label: "Conta B", fiveHourPercent: 100, weeklyPercent: null, blocked: true, measuredAt: null },
      ],
    };
    renderApp(settingsFetch(settingsRoutes(settingsResponse({ usage }))), "#/configuracoes");

    expect(await screen.findByText("5 horas: 100% · semana: sem medição")).toBeInTheDocument();
    expect(screen.getByText("Bloqueada até o plano renovar")).toBeInTheDocument();
  });

  it("Given no usage, When Settings opens, Then the block is not shown", async () => {
    renderApp(settingsFetch(), "#/configuracoes");

    await screen.findByRole("heading", { name: "Limites" });
    expect(screen.queryByText("Uso do plano")).not.toBeInTheDocument();
  });
});

describe("AC-O-68 the read only section", () => {
  it("Given the items the assistant sent, When the section opens, Then each is listed and nothing in it can be edited", async () => {
    renderApp(settingsFetch(), "#/configuracoes/read-only");

    const heading = await screen.findByRole("heading", { name: "Só leitura" });
    const section = heading.closest("section") as HTMLElement;
    for (const label of [
      "Quem pode enviar mensagens por você",
      "Confirmação por código do autenticador",
      "Acesso ao terminal",
      "Contas usadas",
      "Modo de permissão",
      "Ajustes de confirmação por ferramenta",
      "Canal pelo painel",
    ]) {
      expect(within(section).getByText(label)).toBeInTheDocument();
    }
    expect(within(section).getByText("Só depois da sua confirmação")).toBeInTheDocument();
    expect(within(section).getByText("2 contatos")).toBeInTheDocument();
    expect(within(section).getByText("3 ajustes")).toBeInTheDocument();
    expect(within(section).getByText("Ativo")).toBeInTheDocument();
    expect(within(section).getAllByText("Desligado").length).toBeGreaterThan(0);
    expect(within(section).queryAllByRole("textbox")).toEqual([]);
    expect(within(section).queryAllByRole("checkbox")).toEqual([]);
    expect(within(section).queryAllByRole("button")).toEqual([]);
    expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
  });

  it("Given internal keys and unknown values, When the section opens, Then none is printed and only product words show", async () => {
    const routes = settingsRoutes(
      settingsResponse({
        readOnly: [
          {
            id: "send_policy",
            value: "some_new_mode",
            details: { dryRun: true, internalSwitch: "enabled", recipients: "someone@example.com" },
          },
          { id: "permission_mode", value: "bypassEverything" },
          { id: "shell_access", value: "yes" },
        ],
      }),
    );
    renderApp(settingsFetch(routes), "#/configuracoes/read-only");

    const heading = await screen.findByRole("heading", { name: "Só leitura" });
    const section = heading.closest("section") as HTMLElement;
    expect(within(section).getByText("Quem pode enviar mensagens por você")).toBeInTheDocument();
    expect(within(section).getByText("Modo de teste (nada é enviado de verdade)")).toBeInTheDocument();
    for (const raw of [
      "some_new_mode",
      "internalSwitch",
      "enabled",
      "someone@example.com",
      "bypassEverything",
      "dryRun",
      "send_policy",
      "permission_mode",
    ]) {
      expect(section.textContent ?? "").not.toContain(raw);
    }
  });

  it("Given an assistant that sent nothing for the section, Then it says so", async () => {
    renderApp(settingsFetch(settingsRoutes(settingsResponse({ readOnly: [] }))), "#/configuracoes/read-only");

    expect(await screen.findByText("O assistente não informou nada para esta seção.")).toBeInTheDocument();
  });
});

describe("the history", () => {
  it("Given past changes, When the section opens, Then each shows what changed, when, and whether a code confirmed it", async () => {
    const routes = settingsRoutes();
    routes["GET /api/settings/history"] = () =>
      json({
        changes: [
          {
            id: "h2",
            at: Date.UTC(2026, 11, 1, 15, 30),
            scope: "assistant",
            key: RUNS,
            from: 10,
            to: 40,
            confirmedWithCode: true,
          },
          {
            id: "h1",
            at: Date.UTC(2026, 11, 1, 15, 0),
            scope: "assistant",
            key: RUNS,
            from: 20,
            to: 10,
            confirmedWithCode: false,
          },
        ],
      });
    renderApp(settingsFetch(routes), "#/configuracoes/history");

    expect(await screen.findByText("de 10 por hora para 40 por hora")).toBeInTheDocument();
    expect(screen.getByText("de 20 por hora para 10 por hora")).toBeInTheDocument();
    expect(screen.getByText("confirmada com código")).toBeInTheDocument();
    expect(screen.getByText("sem código")).toBeInTheDocument();
  });

  it("Given no changes, When the section opens, Then it says nothing was recorded", async () => {
    renderApp(settingsFetch(), "#/configuracoes/history");

    expect(await screen.findByText("Nenhuma mudança registrada ainda.")).toBeInTheDocument();
  });

  it("Given a full page, When the owner asks for more, Then the next page continues from the last change", async () => {
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `h${start - index}`,
        at: 1_000_000 + (start - index) * 1000,
        scope: "panel",
        key: STEPS,
        from: 60,
        to: 30,
        confirmedWithCode: false,
      }));
    const routes = settingsRoutes();
    routes["GET /api/settings/history"] = ({ url }) =>
      json({ changes: url.searchParams.has("before") ? page(5, 2) : page(100, 30) });
    const fake = settingsFetch(routes);
    const { user } = renderApp(fake, "#/configuracoes/history");

    await user.click(await screen.findByRole("button", { name: "Carregar mais" }));

    await waitFor(() => expect(screen.getAllByText("sem código")).toHaveLength(32));
    const more = fake.calls.filter((entry) => entry.url.searchParams.has("before"));
    expect(more[0]?.url.searchParams.get("before")).toBe(String(1_000_000 + 71 * 1000));
    expect(screen.queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument();
  });
});
