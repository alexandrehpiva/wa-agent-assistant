import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseRoute, subjectHref } from "../../routes.js";
import { createFakeFetch, json, kitchen } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas } from "./fixtures.js";

const tombstone = {
  ...kitchen,
  id: "s-old",
  title: "Cozinha (antigo)",
  state: "merged" as const,
  mergedInto: "s-kitchen",
};

function serverWithTombstone() {
  const server = organizationServer({ subjects: [...allSubjects, tombstone], groups: [atlas] });
  server.routes["GET /api/events"] = () => json({ events: [] });
  return server;
}

describe("a link to a merged subject (tombstone)", () => {
  it("Given a link to a tombstone, When it opens, Then the screen goes to the destination and says where the link came from (AC-O-51)", async () => {
    renderApp(createFakeFetch(serverWithTombstone().routes), subjectHref("s-old"));

    expect(await screen.findByRole("heading", { level: 2, name: "Reforma da cozinha" })).toBeInTheDocument();
    expect(
      await screen.findByText("“Cozinha (antigo)” foi mesclado neste assunto. Você está vendo o destino."),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe("#/assunto/s-kitchen?de=s-old");
  });

  it("Given the notice, When the owner dismisses it, Then it goes away and the address keeps only the destination", async () => {
    const { user } = renderApp(createFakeFetch(serverWithTombstone().routes), subjectHref("s-old"));
    const notice = await screen.findByText(/foi mesclado neste assunto/);

    await user.click(
      within(notice.closest(".tombstone-notice") as HTMLElement).getByRole("button", { name: "Entendi" }),
    );

    await waitFor(() => expect(screen.queryByText(/foi mesclado neste assunto/)).not.toBeInTheDocument());
    expect(window.location.hash).toBe("#/assunto/s-kitchen");
  });

  it("Given a reload on the destination with the origin in the address, When the page opens, Then the notice shows again", async () => {
    renderApp(createFakeFetch(serverWithTombstone().routes), subjectHref("s-kitchen", "s-old"));

    expect(await screen.findByText(/“Cozinha \(antigo\)” foi mesclado neste assunto/)).toBeInTheDocument();
  });

  it("Given an ordinary subject link, When it opens, Then there is no notice and no redirect", async () => {
    renderApp(createFakeFetch(serverWithTombstone().routes), subjectHref("s-kitchen"));

    expect(await screen.findByRole("heading", { level: 2, name: "Reforma da cozinha" })).toBeInTheDocument();
    expect(screen.queryByText(/foi mesclado/)).not.toBeInTheDocument();
    expect(window.location.hash).toBe("#/assunto/s-kitchen");
  });
});

describe("routes", () => {
  it("Given a subject address with and without the origin, When parsed, Then the origin is read only when present", () => {
    expect(parseRoute("#/assunto/s1")).toEqual({ kind: "subject", id: "s1" });
    expect(parseRoute("#/assunto/s1?de=s0")).toEqual({ kind: "subject", id: "s1", from: "s0" });
    expect(parseRoute(subjectHref("a b", "c/d"))).toEqual({ kind: "subject", id: "a b", from: "c/d" });
  });

  it("Given the address of the suggestions, When parsed, Then it is its own route and the other routes are unchanged", () => {
    expect(parseRoute("#/sugestoes")).toEqual({ kind: "proposals" });
    expect(parseRoute("#/saude")).toEqual({ kind: "health" });
    expect(parseRoute("#/")).toEqual({ kind: "home" });
  });
});
