/**
 * The mirror of what the daemon asks the owner: it opens an urgent entry on the panel when a request appears, ends it
 * when it leaves the list (answered, or expired once its deadline passed), tries again while the panel is out of reach,
 * and never decides or holds anything of the request. The sink is a double; the real one is checked against a panel
 * double at the end.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OwnerRequestMirror,
  type OwnerRequestSink,
  type OwnerRequestView,
} from "../../src/panel/owner-request-mirror.js";
import { createPanelOwnerRequestSink } from "../../src/panel/owner-request-sink.js";
import { FakePanel, makePanelHome } from "./helpers.js";

const START = 1_800_000_000_000;

const view = (key: string, overrides: Partial<OwnerRequestView> = {}): OwnerRequestView => ({
  key,
  kind: "approval",
  text: "An action waits for your yes or no",
  expiresAt: START + 600_000,
  ...overrides,
});

function world() {
  const clock = { now: START };
  const state = { views: [] as OwnerRequestView[], down: false };
  const calls: { op: "open" | "settle"; body: Record<string, unknown> }[] = [];
  const sink: OwnerRequestSink = {
    open: async (request) => {
      if (state.down) throw new Error("panel off");
      calls.push({ op: "open", body: { ...request } });
    },
    settle: async (request) => {
      if (state.down) throw new Error("panel off");
      calls.push({ op: "settle", body: { ...request } });
    },
  };
  const mirror = new OwnerRequestMirror({ list: () => state.views, sink, now: () => clock.now });
  return { mirror, state, clock, calls };
}

describe("the owner request mirror", () => {
  it("Given a request appears, When the list is read, Then the panel gets it once with its kind, line and deadline", async () => {
    const { mirror, state, calls } = world();
    state.views = [view("approval:a1")];

    await mirror.refresh();
    await mirror.refresh();

    expect(calls).toEqual([
      {
        op: "open",
        body: {
          key: "approval:a1",
          kind: "approval",
          text: "An action waits for your yes or no",
          expiresAt: START + 600_000,
        },
      },
    ]);
  });

  it("Given a request that leaves the list before its deadline, Then the panel is told it was answered, once", async () => {
    const { mirror, state, clock, calls } = world();
    state.views = [view("approval:a1")];
    await mirror.refresh();

    clock.now += 60_000;
    state.views = [];
    await mirror.refresh();
    await mirror.refresh();

    expect(calls.map((call) => call.op)).toEqual(["open", "settle"]);
    expect(calls[1]?.body).toEqual({ key: "approval:a1", state: "answered" });
  });

  it("Given a request that leaves the list after its deadline, Then the panel is told it expired", async () => {
    const { mirror, state, clock, calls } = world();
    state.views = [view("group_send:g1", { kind: "group_send", expiresAt: START + 900_000 })];
    await mirror.refresh();

    clock.now += 900_000;
    state.views = [];
    await mirror.refresh();

    expect(calls[1]?.body).toEqual({ key: "group_send:g1", state: "expired" });
  });

  it("Given several requests, Then each has its own entry and ends on its own", async () => {
    const { mirror, state, calls } = world();
    state.views = [view("approval:a1"), view("code:c1", { kind: "code" })];
    await mirror.refresh();

    state.views = [view("code:c1", { kind: "code" })];
    await mirror.refresh();

    expect(calls.filter((call) => call.op === "open").map((call) => call.body.key)).toEqual([
      "approval:a1",
      "code:c1",
    ]);
    expect(calls.filter((call) => call.op === "settle").map((call) => call.body.key)).toEqual([
      "approval:a1",
    ]);
    expect(mirror.keys()).toEqual(["code:c1"]);
  });

  it("Given a panel that is out of reach, When it comes back while the request still waits, Then the request is opened then", async () => {
    const { mirror, state, calls } = world();
    state.down = true;
    state.views = [view("approval:a1")];
    await mirror.refresh();
    expect(calls).toEqual([]);

    state.down = false;
    await mirror.refresh();

    expect(calls.map((call) => call.op)).toEqual(["open"]);
  });

  it("Given a request that lapsed while the panel was out of reach, Then nothing is opened for it and nothing is settled", async () => {
    const { mirror, state, clock, calls } = world();
    state.down = true;
    state.views = [view("approval:a1")];
    await mirror.refresh();

    clock.now += 700_000;
    state.down = false;
    await mirror.refresh();
    state.views = [];
    await mirror.refresh();

    expect(calls).toEqual([]);
  });

  it("Given the panel goes off while a request ends, Then the end is told when it comes back", async () => {
    const { mirror, state, calls } = world();
    state.views = [view("approval:a1")];
    await mirror.refresh();
    state.down = true;
    state.views = [];
    await mirror.refresh();

    state.down = false;
    await mirror.refresh();

    expect(calls.map((call) => call.op)).toEqual(["open", "settle"]);
  });

  it("Given a source that throws, Then the round is skipped and nothing that is open is ended", async () => {
    const calls: string[] = [];
    let broken = false;
    const mirror = new OwnerRequestMirror({
      list: () => {
        if (broken) throw new Error("source failed");
        return [view("approval:a1")];
      },
      sink: {
        open: async () => void calls.push("open"),
        settle: async () => void calls.push("settle"),
      },
      now: () => START,
    });
    await mirror.refresh();
    broken = true;
    await mirror.refresh();
    expect(calls).toEqual(["open"]);
  });

  it("Given a key with odd characters and a long text, Then the key is made safe and the text is one short line", async () => {
    const { mirror, state, calls } = world();
    state.views = [view("approval:a 1/é", { text: `Line one\n\n  line two ${"x".repeat(400)}` })];

    await mirror.refresh();

    const body = calls[0]?.body as { key: string; text: string };
    expect(body.key).toBe("approval:a_1__");
    expect(body.text.startsWith("Line one line two")).toBe(true);
    expect(body.text).not.toContain("\n");
    expect(Array.from(body.text).length).toBeLessThanOrEqual(240);
  });

  it("Given the timer runs, When stopped, Then it reads no more", async () => {
    let reads = 0;
    const mirror = new OwnerRequestMirror({
      list: () => {
        reads += 1;
        return [];
      },
      sink: { open: async () => undefined, settle: async () => undefined },
      intervalMs: 5,
    });
    mirror.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    mirror.stop();
    const seen = reads;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(seen).toBeGreaterThan(1);
    expect(reads).toBe(seen);
  });
});

describe("the sink toward the panel", () => {
  let panel: FakePanel;
  let home: ReturnType<typeof makePanelHome>;

  beforeEach(async () => {
    panel = await FakePanel.start();
    panel.handler = (request) =>
      request.path.endsWith("/settle")
        ? { json: { ok: true, found: true } }
        : { json: { notification: { id: "req:approval:a1", at: 1 }, duplicate: false } };
    home = makePanelHome({ url: panel.url });
  });
  afterEach(async () => {
    await panel.stop();
    home.dispose();
  });

  it("Given a panel, When a request opens and ends, Then the panel receives the two calls on the agent routes with the agent token", async () => {
    const sink = createPanelOwnerRequestSink(home.env);

    await sink.open({ key: "approval:a1", kind: "approval", text: "Yes or no", expiresAt: START });
    await sink.settle({ key: "approval:a1", state: "answered" });

    expect(panel.calls.map((call) => [call.method, call.path])).toEqual([
      ["POST", "/api/agent/owner-requests"],
      ["POST", "/api/agent/owner-requests/settle"],
    ]);
    expect(panel.calls[0]?.body).toEqual({
      key: "approval:a1",
      kind: "approval",
      text: "Yes or no",
      expiresAt: START,
    });
    expect(String(panel.calls[0]?.headers.authorization)).toMatch(/^Bearer /);
  });

  it("Given no panel installed, When a request opens, Then the call fails quietly for the mirror to try again", async () => {
    const empty = makePanelHome();
    await expect(
      createPanelOwnerRequestSink(empty.env).open({ key: "k", kind: "card", text: "t", expiresAt: START }),
    ).rejects.toThrow();
    empty.dispose();
  });
});
