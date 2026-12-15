import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createFakeFetch, FakeEventSource, json, kitchen, makeGroup, makeSubject } from "../test/fakes.js";
import { renderApp } from "../test/render-app.js";
import { baseRoutes } from "../test/routes.js";
import { createChatBus } from "./chat-bus.js";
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

describe("live updates of the organization", () => {
  it("Given the list shows folders, When a group notice arrives, Then the folders and the subject rows are fetched again", async () => {
    const routes = baseRoutes();
    routes["GET /api/groups"] = () => json({ groups: [makeGroup({ id: "g1", title: "Projeto Atlas" })] });
    const fake = createFakeFetch(routes);
    renderApp(fake);
    await screen.findByText("Projeto Atlas");
    expect(fake.count("GET /api/groups")).toBe(1);

    fake.setRoute("GET /api/groups", () =>
      json({ groups: [makeGroup({ id: "g1", title: "Atlas renomeado" })] }),
    );
    act(() => FakeEventSource.last().emitChange({ type: "group", groupId: "g1" }));

    expect(await screen.findByText("Atlas renomeado")).toBeInTheDocument();
    expect(fake.count("GET /api/subjects")).toBe(2);
  });

  it("Given the list is open, When an organize notice arrives, Then subjects and folders are fetched again", async () => {
    const fake = createFakeFetch(baseRoutes());
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    fake.setRoute("GET /api/subjects", () =>
      json({ subjects: [makeSubject({ id: "s-merged", title: "Depois da mesclagem" })] }),
    );
    act(() => FakeEventSource.last().emitChange({ type: "organize", batchId: "b1" }));

    expect(await screen.findByText("Depois da mesclagem")).toBeInTheDocument();
    expect(fake.count("GET /api/groups")).toBe(2);
  });

  it("Given each kind of notice, When matched, Then it reaches exactly the queries it can change", () => {
    const organize = matcherFor({ type: "organize", changeId: "c1" });
    const group = matcherFor({ type: "group", groupId: "g1" });
    const proposal = matcherFor({ type: "proposal", proposalId: "p1" });

    for (const matches of [organize, group]) {
      expect(matches("subjects:open")).toBe(true);
      expect(matches("subject:s1")).toBe(true);
      expect(matches("groups:active")).toBe(true);
      expect(matches("changes:subject:s1:50")).toBe(true);
      expect(matches("undo-preview:batch:b1")).toBe(true);
      expect(matches("events:s1:all")).toBe(true);
      expect(matches("views:s1")).toBe(false);
      expect(matches("health")).toBe(false);
    }
    expect(proposal("proposals:pending")).toBe(true);
    expect(proposal("subjects:open")).toBe(false);
  });

  it("Given a notification notice, When matched, Then it reaches only the list of notifications", () => {
    const notice = matcherFor({ type: "notification", notificationId: "n1" });

    expect(notice("notifications")).toBe(true);
    expect(notice("events:all-subjects:pending_open")).toBe(false);
    expect(notice("subjects:open")).toBe(false);
    expect(parseChange(JSON.stringify({ type: "notification", notificationId: "n1" }))).not.toBeNull();
  });
});

describe("change parsing", () => {
  it("Given malformed stream data, When parsed, Then it is rejected and everything is refreshed", () => {
    expect(parseChange("not json")).toBeNull();
    expect(parseChange(JSON.stringify({ type: "unknown" }))).toBeNull();
    expect(matcherFor(null)("anything")).toBe(true);
  });

  it("Given organize, group and proposal notices, When parsed, Then well-formed ones pass and an organize notice needs exactly one of batch or change", () => {
    expect(parseChange(JSON.stringify({ type: "group", groupId: "g1" }))).toEqual({
      type: "group",
      groupId: "g1",
    });
    expect(parseChange(JSON.stringify({ type: "proposal", proposalId: "p1" }))).not.toBeNull();
    expect(parseChange(JSON.stringify({ type: "organize", batchId: "b1" }))).not.toBeNull();
    expect(parseChange(JSON.stringify({ type: "organize", changeId: "c1" }))).not.toBeNull();
    expect(parseChange(JSON.stringify({ type: "organize" }))).toBeNull();
    expect(parseChange(JSON.stringify({ type: "organize", batchId: "b1", changeId: "c1" }))).toBeNull();
  });

  it("Given a subject change, When matched, Then only that subject and the lists are affected", () => {
    const matches = matcherFor({ type: "subject", subjectId: "s1" });

    expect(matches("subjects:open")).toBe(true);
    expect(matches("subject:s1")).toBe(true);
    expect(matches("subject:s2")).toBe(false);
    expect(matches("events:s1:all")).toBe(false);
  });
});

describe("live updates of the chat", () => {
  it("Given subscribers on the chat bus, Then each gets the raw frames in order until it leaves", () => {
    const received: string[] = [];
    const bus = createChatBus();
    const off = bus.subscribe((raw) => received.push(raw));
    bus.publish("a");
    bus.publish("b");
    off();
    bus.publish("c");
    expect(received).toEqual(["a", "b"]);
  });

  it("Given the chat bus, Then resumed and reopen signals reach only those who listen, until they leave", () => {
    const bus = createChatBus();
    const resumed = vi.fn();
    const reopen = vi.fn();
    const offResumed = bus.onResumed(resumed);
    const offReopen = bus.onReopenRequest(reopen);
    bus.publishResumed();
    bus.requestReopen();
    offResumed();
    offReopen();
    bus.publishResumed();
    bus.requestReopen();
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it("Given a chat frame with an id, When the tab comes back to the foreground, Then a new connection resumes from that id", async () => {
    const fake = createFakeFetch(baseRoutes());
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");
    act(() => {
      FakeEventSource.last().open();
      FakeEventSource.last().emitChat({ type: "chat.connection", connected: true }, 41);
      FakeEventSource.last().emitChat({ type: "chat.connection", connected: true });
    });
    const first = FakeEventSource.last();
    expect(first.url).not.toContain("lastEventId");

    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const second = FakeEventSource.last();
    expect(second).not.toBe(first);
    expect(first.readyState).toBe(2);
    expect(second.url).toContain("lastEventId=41");
  });
});
