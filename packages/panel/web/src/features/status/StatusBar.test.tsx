import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, healthyHealth, json, minutesAgo } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

describe("status bar", () => {
  it("Given a healthy panel, When it opens, Then it shows when the messages were last organized", async () => {
    renderApp(createFakeFetch(baseRoutes()));

    expect(await screen.findByText("Atualizado há 2 min")).toBeInTheDocument();
  });

  it("Given the assistant is not reachable, When the panel opens, Then it warns that the assistant is disconnected", async () => {
    const routes = baseRoutes();
    routes["GET /api/health"] = () => json({ ...healthyHealth, daemon: { reachable: false, state: null } });
    renderApp(createFakeFetch(routes));

    expect(await screen.findByText("Assistente desconectado")).toBeInTheDocument();
    expect(screen.getByText("O painel segue mostrando o que já foi organizado.")).toBeInTheDocument();
  });

  it.each([
    ["stopped", "WhatsApp desconectado"],
    ["logged_out", "WhatsApp desconectado"],
    ["awaiting_login", "WhatsApp desconectado"],
    ["connecting", "Reconectando ao WhatsApp"],
    ["reconnecting", "Reconectando ao WhatsApp"],
  ])(
    "Given the assistant is reachable but WhatsApp is %s, When the panel opens, Then it shows %s",
    async (state, text) => {
      const routes = baseRoutes();
      routes["GET /api/health"] = () => json({ ...healthyHealth, daemon: { reachable: true, state } });
      renderApp(createFakeFetch(routes));

      expect(await screen.findByText(text)).toBeInTheDocument();
    },
  );

  it("Given the last organization attempt failed, When the panel opens, Then an error about it shows", async () => {
    const routes = baseRoutes();
    routes["GET /api/health"] = () =>
      json({
        ...healthyHealth,
        ingest: { ...healthyHealth.ingest, lastError: "timeout", lastBatchAt: minutesAgo(30) },
      });
    renderApp(createFakeFetch(routes));

    expect(await screen.findByText("Erro ao organizar as mensagens")).toBeInTheDocument();
  });

  it("Given the server is down, When the panel opens, Then it says it has no connection", async () => {
    const routes = baseRoutes();
    routes["GET /api/health"] = () => json({ error: { code: "internal", message: "x" } }, 500);
    renderApp(createFakeFetch(routes));

    expect(await screen.findByText("Painel sem conexão com o servidor")).toBeInTheDocument();
  });
});

describe("session expiry", () => {
  it("Given the server answers 401, When the panel loads, Then the Sessão expirada screen shows how to open it again", async () => {
    const routes = baseRoutes();
    routes["GET /api/subjects"] = () => json({ error: { code: "unauthorized", message: "no cookie" } }, 401);
    renderApp(createFakeFetch(routes));

    expect(await screen.findByRole("heading", { name: "Sessão expirada" })).toBeInTheDocument();
    expect(screen.getByText("wa-panel open")).toBeInTheDocument();
  });
});
