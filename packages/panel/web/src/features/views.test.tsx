import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, json, makeView } from "../test/fakes.js";
import { renderApp } from "../test/render-app.js";
import { baseRoutes } from "../test/routes.js";

const markdownView = makeView({ id: "v-md", title: "Resumo do orçamento" });
const htmlView = makeView({ id: "v-html", title: "Comparativo", format: "html" });

function viewRoutes() {
  const routes = baseRoutes();
  routes["GET /api/views"] = () => json({ views: [markdownView, htmlView] });
  routes["GET /api/views/v-md"] = () =>
    json({
      view: {
        ...markdownView,
        body: '## Totais\n\n| Item | Valor |\n|---|---|\n| Armário | 100 |\n\n<script>window.hacked = true</script>\n\n<img src=x onerror="window.hacked = true">\n\n[sair](javascript:alert(1))',
      },
    });
  return routes;
}

describe("published views", () => {
  it("Given a markdown view, When opened, Then it renders as formatted text without raw HTML", async () => {
    const { user, container } = renderApp(createFakeFetch(viewRoutes()), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Abrir: Resumo do orçamento" }));

    expect(await screen.findByRole("heading", { name: "Totais" })).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it("Given an HTML view, When opened, Then it sits in a frame whose sandbox is exactly allow-scripts", async () => {
    const { user } = renderApp(createFakeFetch(viewRoutes()), "#/assunto/s-kitchen");

    await user.click(await screen.findByRole("button", { name: "Abrir: Comparativo" }));

    const item = screen.getByText("Comparativo").closest("li");
    if (!item) throw new Error("view not found");
    const frame = within(item).getByTitle("Vista: Comparativo");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe("/views/v-html/frame");
  });
});
