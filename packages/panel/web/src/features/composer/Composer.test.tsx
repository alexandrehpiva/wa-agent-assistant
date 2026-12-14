import { screen } from "@testing-library/react";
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
});
