import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, minutesAgo } from "../../test/fakes.js";
import { renderApp } from "../../test/render-app.js";
import { baseRoutes } from "../../test/routes.js";

function outgoing(status: "accepted" | "refused", reason: string | null) {
  return {
    id: "o1",
    subjectId: "s-kitchen",
    text: "x",
    status,
    reason,
    runId: null,
    createdAt: minutesAgo(0),
  };
}

describe("composer", () => {
  it("Given a subject is open, When the owner sends a message, Then it goes with the subject, and acceptance shows", async () => {
    const routes = baseRoutes();
    routes["POST /api/assistant/messages"] = () => json({ outgoing: outgoing("accepted", null), event: {} });
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");

    await user.type(
      await screen.findByLabelText("Mensagem ao assistente sobre Reforma da cozinha"),
      "Confirme o orçamento",
    );
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    expect(await screen.findByText("Enviada. O assistente recebeu o pedido.")).toBeInTheDocument();
    expect(fake.calls.find((c) => c.method === "POST")?.body).toEqual({
      text: "Confirme o orçamento",
      subjectId: "s-kitchen",
    });
    expect(screen.getByRole("textbox", { name: /Mensagem ao assistente/ })).toHaveValue("");
  });

  it("Given the assistant refuses, When the owner sends, Then the reason shows and the text stays for another try", async () => {
    const routes = baseRoutes();
    routes["POST /api/assistant/messages"] = () =>
      json({ outgoing: outgoing("refused", "Há outro pedido em andamento."), event: {} });
    const { user } = renderApp(createFakeFetch(routes));

    await user.type(await screen.findByLabelText("Mensagem ao assistente"), "Olá");
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "O assistente recusou: Há outro pedido em andamento.",
    );
    expect(screen.getByLabelText("Mensagem ao assistente")).toHaveValue("Olá");
  });

  it("Given the owner unticks the subject link, When sending, Then the message goes without a subject", async () => {
    const routes = baseRoutes();
    routes["POST /api/assistant/messages"] = () => json({ outgoing: outgoing("accepted", null), event: {} });
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("checkbox", { name: "Ligar ao assunto aberto" }));
    await user.type(screen.getByRole("textbox", { name: /Mensagem ao assistente/ }), "Pergunta geral");
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    await screen.findByText("Enviada. O assistente recebeu o pedido.");
    expect(fake.calls.find((c) => c.method === "POST")?.body).toEqual({
      text: "Pergunta geral",
      subjectId: null,
    });
  });

  it("Given text typed in the box of a subject, When the app is closed and opened again, Then the box comes back filled, and sending clears it", async () => {
    window.localStorage.clear();
    const routes = baseRoutes();
    routes["POST /api/assistant/messages"] = () => json({ outgoing: outgoing("accepted", null), event: {} });
    const first = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    await first.user.type(
      await screen.findByLabelText("Mensagem ao assistente sobre Reforma da cozinha"),
      "texto pela metade",
    );
    first.unmount();

    const second = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    const box = await screen.findByLabelText("Mensagem ao assistente sobre Reforma da cozinha");
    expect(box).toHaveValue("texto pela metade");

    await second.user.click(screen.getByRole("button", { name: "Enviar" }));
    expect(await screen.findByText("Enviada. O assistente recebeu o pedido.")).toBeInTheDocument();
    expect(window.localStorage.getItem("wa-panel-composer-draft:s-kitchen")).toBeNull();
  });

  it("Given a server that takes 5 s, When the owner taps send, Then the box is free in under 200 ms and the message shows as sending", async () => {
    const routes = baseRoutes();
    // The slow server: the answer is held until the test lets it go.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    routes["POST /api/assistant/messages"] = async () => {
      await held;
      return json({ outgoing: outgoing("accepted", null), event: {} });
    };
    const fake = createFakeFetch(routes);
    const { user } = renderApp(fake, "#/assunto/s-kitchen");
    const box = await screen.findByLabelText("Mensagem ao assistente sobre Reforma da cozinha");
    await user.type(box, "Confirme o orçamento");

    const startedAt = performance.now();
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(box).toHaveValue(""));
    const freedAfterMs = performance.now() - startedAt;

    expect(freedAfterMs).toBeLessThan(200);
    expect(box).toBeEnabled();
    expect(screen.getByText("Enviando: Confirme o orçamento")).toBeInTheDocument();
    expect(screen.getByText("Enviando ao assistente...")).toBeInTheDocument();

    // And a second message goes out while the first is still on its way.
    await user.type(box, "Outra coisa");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(fake.count("POST /api/assistant/messages")).toBe(2));
    expect(screen.getByText("Enviando 2 mensagens ao assistente...")).toBeInTheDocument();

    release();
    expect(await screen.findByText("Enviada. O assistente recebeu o pedido.")).toBeInTheDocument();
    expect(screen.queryByText(/^Enviando:/)).not.toBeInTheDocument();
  });

  it("Given the send fails, When the owner taps send, Then the text and the pending chip come back with a plain error and a retry that works", async () => {
    window.localStorage.clear();
    const routes = baseRoutes();
    let attempts = 0;
    routes["POST /api/assistant/messages"] = () => {
      attempts += 1;
      return attempts === 1
        ? { status: 502, json: { error: { code: "bad_gateway", message: "x" } } }
        : json({ outgoing: outgoing("accepted", null), event: {} });
    };
    const { user } = renderApp(createFakeFetch(routes), "#/assunto/s-kitchen");
    const box = await screen.findByLabelText("Mensagem ao assistente sobre Reforma da cozinha");
    await user.type(box, "Não perder este texto");
    await user.click(screen.getByRole("button", { name: "Enviar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível falar com o painel.");
    expect(screen.getByRole("alert")).toHaveTextContent("O texto voltou para a caixa");
    expect(box).toHaveValue("Não perder este texto");
    expect(window.localStorage.getItem("wa-panel-composer-draft:s-kitchen")).toBe("Não perder este texto");

    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));

    expect(await screen.findByText("Enviada. O assistente recebeu o pedido.")).toBeInTheDocument();
    expect(box).toHaveValue("");
    expect(attempts).toBe(2);
  });
});
