import { act, screen, waitFor, within } from "@testing-library/react";
import { settingEntry } from "@wa-agent/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_UNDO_TOAST_SECONDS } from "../../data/organize-settings.js";
import { createFakeFetch, FakeEventSource, json, makeChange } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { renderApp } from "../../test/render-app.js";
import { allSubjects, atlas, kitchenMerged } from "./fixtures.js";

const mergeBatch = [
  makeChange({
    id: "m1",
    op: "events_move",
    actor: "assistant",
    reason: "Mesmo assunto criado duas vezes",
    target: { kind: "subject", id: "s-trip" },
    affectedEventCount: 4,
    batchId: "b1",
  }),
  makeChange({
    id: "m2",
    op: "subject_redirect",
    actor: "assistant",
    reason: "Mesmo assunto criado duas vezes",
    target: { kind: "subject", id: "s-kitchen" },
    fields: ["state", "mergedInto"],
    before: { state: "open" },
    after: { state: "merged", mergedInto: "s-trip" },
    batchId: "b1",
  }),
];

/** The screen open on a panel where the assistant has just merged "Reforma da cozinha" into "Viagem de fim de ano". */
async function openWithMerge(panelSettings?: () => ReturnType<typeof json>) {
  const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
  server.state.changes = mergeBatch;
  if (panelSettings) server.routes["GET /api/settings/panel"] = panelSettings;
  const fake = createFakeFetch(server.routes);
  const view = renderApp(fake);
  await screen.findByText("Reforma da cozinha");
  act(() => FakeEventSource.last().open());
  const merge = () => {
    server.state.subjects = server.state.subjects.map((s) => (s.id === "s-kitchen" ? kitchenMerged : s));
    act(() => FakeEventSource.last().emitChange({ type: "organize", batchId: "b1" }));
  };
  return { ...view, fake, server, merge };
}

afterEach(() => vi.useRealTimers());

describe("the notice with Desfazer", () => {
  it("Given the screen is open, When the assistant merges two subjects, Then a notice names who did what and the list updates (AC-O-50)", async () => {
    const { merge } = await openWithMerge();

    merge();

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText("O assistente mesclou “Reforma da cozinha” em “Viagem de fim de ano”"),
    ).toBeInTheDocument();
    expect(within(region).getByRole("button", { name: "Desfazer" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /Reforma da cozinha/ })).not.toBeInTheDocument(),
    );
  });

  it("Given that notice, When the owner presses Desfazer, Then the whole batch is undone and a confirmation replaces it", async () => {
    const { merge, user, fake } = await openWithMerge();
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });

    await user.click(await within(region).findByRole("button", { name: "Desfazer" }));

    expect(await within(region).findByText("Alteração desfeita.")).toBeInTheDocument();
    const undo = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/organize/undo");
    expect(undo?.body).toEqual({ batchId: "b1" });
    expect(within(region).queryByText(/mesclou/)).not.toBeInTheDocument();
  });

  it("Given the same notice arrives twice, When it is handled, Then only one notice shows", async () => {
    const { merge } = await openWithMerge();

    merge();
    act(() => FakeEventSource.last().emitChange({ type: "organize", batchId: "b1" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/mesclou/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(region).getAllByText(/mesclou/)).toHaveLength(1);
  });

  it("Given a single change by the owner, When its notice arrives, Then it reads Você and offers Desfazer for that change", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    server.state.changes = [
      makeChange({
        id: "o1",
        op: "subject_move",
        actor: "owner",
        target: { kind: "subject", id: "s-kitchen" },
        fields: ["groupId"],
        before: { groupId: null },
        after: { groupId: "g-atlas" },
      }),
    ];
    const fake = createFakeFetch(server.routes);
    const { user } = renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => FakeEventSource.last().emitChange({ type: "organize", changeId: "o1" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText("Você colocou “Reforma da cozinha” na pasta “Projeto Atlas”"),
    ).toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "Desfazer" }));
    await waitFor(() =>
      expect(fake.calls.find((c) => c.url.pathname === "/api/organize/undo")?.body).toEqual({
        changeId: "o1",
      }),
    );
  });

  it("Given a single change buried under many newer ones, When its notice arrives, Then it is asked for by id and the notice shows", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
    const newer = Array.from({ length: 30 }, (_, index) =>
      makeChange({ id: `n${index}`, op: "subject_rename", target: { kind: "subject", id: "s-trip" } }),
    );
    server.state.changes = [
      ...newer,
      makeChange({
        id: "old1",
        op: "subject_move",
        actor: "owner",
        target: { kind: "subject", id: "s-kitchen" },
        fields: ["groupId"],
        before: { groupId: null },
        after: { groupId: "g-atlas" },
      }),
    ];
    const fake = createFakeFetch(server.routes);
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => FakeEventSource.last().emitChange({ type: "organize", changeId: "old1" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(
      await within(region).findByText("Você colocou “Reforma da cozinha” na pasta “Projeto Atlas”"),
    ).toBeInTheDocument();
    const asked = fake.calls.filter(
      (c) => c.url.pathname === "/api/changes" && c.url.searchParams.has("changeId"),
    );
    expect(asked.map((c) => c.url.searchParams.get("changeId"))).toEqual(["old1"]);
  });

  it("Given changes made by the automatic organizer or pending items resolved, When their notices arrive, Then no notice shows", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    server.state.changes = [
      makeChange({
        id: "k1",
        op: "subject_create",
        actor: "classifier",
        target: { kind: "subject", id: "s-kitchen" },
      }),
      makeChange({
        id: "k2",
        op: "pending_resolve",
        actor: "assistant",
        target: { kind: "event", id: "e1" },
      }),
    ];
    const fake = createFakeFetch(server.routes);
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => {
      FakeEventSource.last().emitChange({ type: "organize", changeId: "k1" });
      FakeEventSource.last().emitChange({ type: "organize", changeId: "k2" });
    });

    await waitFor(() => expect(fake.count("GET /api/changes")).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(screen.getByRole("status", { name: "Avisos" })).queryByText(/./)).not.toBeInTheDocument();
  });

  it("Given a change already undone, When its notice arrives, Then no notice shows", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    server.state.changes = mergeBatch.map((change) => ({ ...change, undone: true }));
    const fake = createFakeFetch(server.routes);
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => FakeEventSource.last().emitChange({ type: "organize", batchId: "b1" }));

    await waitFor(() => expect(fake.count("GET /api/changes")).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(screen.getByRole("status", { name: "Avisos" })).queryByText(/./)).not.toBeInTheDocument();
  });

  it("Given the assistant undid something, When its notice arrives, Then it is told without a Desfazer button", async () => {
    const server = organizationServer({ subjects: allSubjects, groups: [] });
    server.state.changes = [
      makeChange({
        id: "u1",
        op: "undo",
        actor: "assistant",
        target: { kind: "subject", id: "s-kitchen" },
        undoOf: "x1",
      }),
    ];
    const fake = createFakeFetch(server.routes);
    renderApp(fake);
    await screen.findByText("Reforma da cozinha");

    act(() => FakeEventSource.last().emitChange({ type: "organize", changeId: "u1" }));

    const region = screen.getByRole("status", { name: "Avisos" });
    expect(await within(region).findByText("O assistente desfez uma alteração")).toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: "Desfazer" })).not.toBeInTheDocument();
  });

  it("Given the undo is refused, When the owner presses Desfazer, Then an alert tells why in plain words", async () => {
    const { merge, user, fake } = await openWithMerge();
    fake.setRoute("POST /api/organize/undo", () =>
      json(
        {
          error: {
            code: "undo_blocked",
            message: "x",
            details: {
              blockedBy: [{ changeId: "z", op: "subject_rename", targetKind: "subject", targetId: "s-trip" }],
            },
          },
        },
        409,
      ),
    );
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });

    await user.click(await within(region).findByRole("button", { name: "Desfazer" }));

    expect(await within(region).findByRole("alert")).toHaveTextContent(
      "Ainda não dá para desfazer: há uma alteração posterior que precisa voltar antes.",
    );
  });
});

describe("how long the notice stays", () => {
  it("Given the default of the registry, When the notice shows, Then it leaves after exactly that many seconds", async () => {
    expect(DEFAULT_UNDO_TOAST_SECONDS).toBe(settingEntry("panel.undoToastSeconds")?.default);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { merge } = await openWithMerge();
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/mesclou/);
    const ms = DEFAULT_UNDO_TOAST_SECONDS * 1000;

    act(() => vi.advanceTimersByTime(ms - 200));
    expect(within(region).getByText(/mesclou/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(400));

    expect(within(region).queryByText(/mesclou/)).not.toBeInTheDocument();
  });

  it("Given the owner saved 4 seconds in Settings, When the notice shows, Then it leaves after 4 seconds, not the default", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { merge } = await openWithMerge(() => json({ undoToastSeconds: 4 }));
    await waitFor(() => expect(DEFAULT_UNDO_TOAST_SECONDS).not.toBe(4));
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/mesclou/);

    act(() => vi.advanceTimersByTime(3800));
    expect(within(region).getByText(/mesclou/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(400));

    expect(within(region).queryByText(/mesclou/)).not.toBeInTheDocument();
  });

  it("Given the panel route fails, When the notice shows, Then it lasts the default of the registry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { merge } = await openWithMerge(() => json({ error: { code: "internal", message: "down" } }, 500));
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/mesclou/);

    act(() => vi.advanceTimersByTime(DEFAULT_UNDO_TOAST_SECONDS * 1000 - 200));
    expect(within(region).getByText(/mesclou/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(400));

    expect(within(region).queryByText(/mesclou/)).not.toBeInTheDocument();
  });

  it("Given the pointer is over the notice, When the time passes, Then it stays, and it leaves after the pointer goes away", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { merge, user } = await openWithMerge();
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });
    const text = await within(region).findByText(/mesclou/);
    const ms = DEFAULT_UNDO_TOAST_SECONDS * 1000;

    await user.hover(text);
    act(() => vi.advanceTimersByTime(ms * 3));
    expect(within(region).getByText(/mesclou/)).toBeInTheDocument();
    await user.unhover(text);
    act(() => vi.advanceTimersByTime(ms + 100));

    expect(within(region).queryByText(/mesclou/)).not.toBeInTheDocument();
  });

  it("Given the notice, When a keyboard user tabs to Desfazer, Then the countdown pauses while it has the focus", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { merge, user } = await openWithMerge();
    merge();
    const region = screen.getByRole("status", { name: "Avisos" });
    await within(region).findByText(/mesclou/);
    const ms = DEFAULT_UNDO_TOAST_SECONDS * 1000;

    const undo = within(region).getByRole("button", { name: "Desfazer" });
    undo.focus();
    act(() => vi.advanceTimersByTime(ms * 2));
    expect(within(region).getByText(/mesclou/)).toBeInTheDocument();
    await user.tab();

    expect(within(region).getByRole("button", { name: "Fechar aviso" })).toHaveFocus();
  });
});
