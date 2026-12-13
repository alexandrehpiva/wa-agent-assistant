import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeFetch, FakeEventSource, json, kitchen, makeSubject } from "../test/fakes.js";
import { renderApp } from "../test/render-app.js";
import { baseRoutes } from "../test/routes.js";
import { matcherFor, parseChange } from "./live.js";

describe("live updates", () => {
  it("Given the panel is open, When a change arrives on the stream, Then the subject list is fetched again and shows the news", async () => {
    const fake = createFakeFetch(baseRoutes());
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");
    expect(fake.count("GET /api/subjects")).toBe(1);

    fake.setRoute("GET /api/subjects", () =>
      json({ subjects: [makeSubject({ id: "s-new", title: "Assunto novo" }), kitchen] }),
    );
    act(() => {
      FakeEventSource.last().open();
      FakeEventSource.last().emitChange({ type: "event", eventId: "e9", subjectId: "s-new" });
    });

    expect(await screen.findByText("Assunto novo")).toBeInTheDocument();
    expect(fake.count("GET /api/subjects")).toBe(2);
  });

  it("Given a change that only touches a view, When it arrives, Then the subject list is not fetched again", async () => {
    const fake = createFakeFetch(baseRoutes());
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => FakeEventSource.last().emitChange({ type: "view", viewId: "v1", subjectId: null }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.count("GET /api/subjects")).toBe(1);
  });

  it("Given the stream drops, When it reconnects, Then the indicator follows and everything on screen is refreshed", async () => {
    const fake = createFakeFetch(baseRoutes());
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    expect(await screen.findByText("Ao vivo")).toBeInTheDocument();

    act(() => FakeEventSource.last().fail(false));
    expect(await screen.findByText("Reconectando")).toBeInTheDocument();
    act(() => FakeEventSource.last().open());

    expect(await screen.findByText("Ao vivo")).toBeInTheDocument();
    await waitFor(() => expect(fake.count("GET /api/subjects")).toBe(2));
  });
});

describe("change parsing", () => {
  it("Given malformed stream data, When parsed, Then it is rejected and everything is refreshed", () => {
    expect(parseChange("not json")).toBeNull();
    expect(parseChange(JSON.stringify({ type: "unknown" }))).toBeNull();
    expect(matcherFor(null)("anything")).toBe(true);
  });

  it("Given a subject change, When matched, Then only that subject and the lists are affected", () => {
    const matches = matcherFor({ type: "subject", subjectId: "s1" });

    expect(matches("subjects:open")).toBe(true);
    expect(matches("subject:s1")).toBe(true);
    expect(matches("subject:s2")).toBe(false);
    expect(matches("events:s1:all")).toBe(false);
  });
});
