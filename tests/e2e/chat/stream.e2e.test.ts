/**
 * The queue and the live text, against the real assistant and the real panel, with the fake `claude`:
 * AC-C-05 (a chat request waits behind a WhatsApp turn), AC-C-15 (first text within 3 s), AC-C-16 (a dropped connection
 * resumes with `Last-Event-ID` with no text lost or doubled), AC-C-20 (the same `clientId` twice), AC-C-21 (Stop) and
 * AC-C-23 (the panel and the assistant restart in the middle of a turn).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { buildScreenText, ChatStream, PanelClient } from "./panel-client.js";
import { type Panel, type Stack, startPanel, startStack, waitFor, waitForAsync } from "./stack.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});

let stack: Stack | undefined;
let panel: Panel | undefined;
const streams: ChatStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) await stream.drop();
  await panel?.stop();
  await stack?.dispose();
  panel = undefined;
  stack = undefined;
});

async function boot(assistant: Record<string, unknown> = {}) {
  stack = await startStack({ assistant });
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  const stream = new ChatStream(panel);
  streams.push(stream);
  await stream.open();
  return { stack, panel, stream, client: new PanelClient(panel) };
}

/** A long answer written in many small pieces, so a connection can be cut in the middle of it. */
const LONG_ANSWER =
  "First paragraph of the answer with enough words to span several pieces. Second sentence that keeps going. " +
  "A third one, because the screen must be able to resume anywhere inside the text. And a last sentence to end.";

describe("the live text", () => {
  it("AC-C-15: Given a streamed reply, when the turn starts, then the first text reaches the browser within 3 s", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: LONG_ANSWER, chunks: 12, chunkMs: 100 } }] });

    await client.send("tell me something long");
    await stream.waitFor(() => stream.ofType("turn.finished")[0], "the turn to finish");

    const started = stream.ofType("turn.started")[0];
    const firstDelta = stream.ofType("assistant.delta")[0];
    expect(started && firstDelta).toBeTruthy();
    expect((firstDelta?.at ?? 0) - (started?.at ?? 0)).toBeLessThan(3000);
    // Several deltas, not one block at the end: the text really streamed.
    expect(stream.ofType("assistant.delta").length).toBeGreaterThan(2);
    // The model was asked for partial messages, and only for this channel.
    expect(s.claude.spawns()[0]?.partial).toBe(true);
  });

  it("AC-C-16: Given the network drops in the middle of an answer, when it returns, then Last-Event-ID completes the answer with no text doubled or lost", async () => {
    const { stack: s, panel: p, stream: first, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: LONG_ANSWER, chunks: 14, chunkMs: 150 } }] });

    await client.send("tell me something long");
    const turnId = (await first.waitFor(() => first.ofType("assistant.delta")[0], "the first text")).turnId;
    const seen = first.lastId;
    await first.drop();

    // The browser reconnects by itself and sends the last id it saw.
    const second = new ChatStream(p);
    streams.push(second);
    await second.open({ header: seen });
    await second.waitFor(() => second.ofType("turn.finished")[0], "the turn to finish");

    const all = [
      ...first.events,
      ...second.events.filter(
        (e) =>
          !first.events.some(
            (x) =>
              x.id === e.id &&
              x.type === e.type &&
              x.type !== "assistant.delta" &&
              x.type !== "assistant.snapshot",
          ),
      ),
    ];
    // No stored event twice.
    const stored = second.events.filter(
      (e) => e.type !== "assistant.delta" && e.type !== "assistant.snapshot",
    );
    for (const event of stored) {
      expect(first.events.some((x) => x.id === event.id && x.type === event.type)).toBe(false);
    }
    // The screen text, built the way the browser builds it, is the whole answer.
    expect(buildScreenText(all, turnId)).toBe(LONG_ANSWER);
    // One answer and one question in the history: the reconnection created nothing twice.
    const history = (await client.history()).body.messages;
    expect(history.map((m) => m.role)).toEqual(["owner", "assistant"]);
    expect(history[1]?.text).toBe(LONG_ANSWER);
  });

  it("AC-C-16: Given the connection is cut and resumed after the turn ended, then the replay brings the final message once", async () => {
    const { stack: s, panel: p, stream: first, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: LONG_ANSWER, chunks: 6, chunkMs: 30 } }] });

    await client.send("tell me something long");
    const turnId = (await first.waitFor(() => first.ofType("assistant.delta")[0], "the first text")).turnId;
    const seen = first.lastId;
    await first.drop();
    // The turn ends while nobody listens.
    await waitForAsync(
      async () =>
        (await client.history()).body.messages.some((m) => m.role === "assistant" && m.text === LONG_ANSWER),
      "the answer to be stored",
    );

    const second = new ChatStream(p);
    streams.push(second);
    await second.open({ header: seen });
    await second.waitFor(() => second.ofType("turn.finished")[0], "the replay of the end of the turn");
    expect(second.ofType("assistant.message")).toHaveLength(1);
    expect(second.ofType("assistant.message")[0]?.message.text).toBe(LONG_ANSWER);
    expect(buildScreenText([...first.events, ...second.events], turnId)).toBe(LONG_ANSWER);
  });
});

describe("the queue, the same message twice and Stop", () => {
  it("AC-C-05: Given a WhatsApp turn running, when a chat request arrives, then it is queued behind it at position 1 and starts after it", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({
      rules: [{ match: "slow phone job", steps: [{ sleep: 1500 }, { say: { text: "Phone job done." } }] }],
      default: [{ say: { text: "Chat answer." } }],
    });

    s.typeOnPhone("do the slow phone job");
    await waitFor(() => s.claude.spawns().length === 1, "the WhatsApp turn to start");
    await client.send("and now the chat");

    const queued = await stream.waitFor(() => stream.ofType("turn.queued")[0], "turn.queued");
    expect(queued.position).toBe(1);
    expect((await client.state()).body).toMatchObject({ status: "queued", queuePosition: 1 });
    await stream.waitFor(() => stream.ofType("turn.finished")[0], "the chat turn to finish");

    const [phone, web] = s.claude.spawns();
    expect(phone?.ownerText).toContain("slow phone job");
    expect(web?.ownerText).toBe("and now the chat");
    // The chat turn started only after the WhatsApp answer was on the phone.
    expect(s.phoneTexts().some((text) => text.includes("Phone job done."))).toBe(true);
    expect((web?.at ?? 0) - (phone?.at ?? 0)).toBeGreaterThan(1400);
    // The two conversations kept their own sessions.
    expect(web?.sessionId).not.toBe(phone?.sessionId);
  });

  it("AC-C-20: Given the same clientId twice, then there is one message and one turn", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: "Once." } }] });

    const first = await client.send("only once", {}, "same-client-id");
    const second = await client.send("only once", {}, "same-client-id");
    await stream.waitFor(() => stream.ofType("turn.finished")[0], "the turn to finish");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.body.message.id).toBe(first.body.message.id);
    expect(s.claude.spawns()).toHaveLength(1);
    expect((await client.history()).body.messages.filter((m) => m.role === "owner")).toHaveLength(1);
    expect(stream.ofType("message.accepted")).toHaveLength(1);
  });

  it("AC-C-21: Given a turn running, when Stop is pressed, then the turn is cancelled like /cancel and turn.failed says cancelled", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: "Starting. ", chunks: 1 } }, { hang: true }] });

    await client.send("a job that never ends");
    await stream.waitFor(() => stream.ofType("assistant.delta")[0], "the turn to be working");
    expect((await client.state()).body.status).toBe("working");

    expect((await client.cancel()).body).toEqual({ cancelled: true });
    const failed = await stream.waitFor(() => stream.ofType("turn.failed")[0], "turn.failed");
    expect(failed.reason).toBe("cancelled");
    expect((await client.state()).body.status).toBe("ready");
    expect((await client.cancel()).body).toEqual({ cancelled: false });
  });

  it("Given a WhatsApp turn running and a chat request waiting, when Stop is pressed, then only the chat request is cancelled", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({
      rules: [{ match: "slow phone job", steps: [{ sleep: 1200 }, { say: { text: "Phone job done." } }] }],
      default: [{ say: { text: "Chat answer." } }],
    });

    s.typeOnPhone("do the slow phone job");
    await waitFor(() => s.claude.spawns().length === 1, "the WhatsApp turn to start");
    await client.send("and now the chat");
    await stream.waitFor(() => stream.ofType("turn.queued")[0], "turn.queued");

    expect((await client.cancel()).body).toEqual({ cancelled: true });
    expect((await stream.waitFor(() => stream.ofType("turn.failed")[0], "turn.failed")).reason).toBe(
      "cancelled",
    );
    // The phone's turn was not touched: its answer still arrives, and the chat turn never ran.
    await waitFor(
      () => s.phoneTexts().some((text) => text.includes("Phone job done.")),
      "the phone answer",
      5000,
    );
    expect(s.claude.spawns()).toHaveLength(1);
  });
});

describe("AC-C-23: restarts in the middle of a turn", () => {
  it("Given the panel restarts mid-turn, then the turn finishes in the assistant and the screen resumes from the journal", async () => {
    const { stack: s, panel: p, stream: first, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: LONG_ANSWER, chunks: 10, chunkMs: 250 } }] });

    await client.send("tell me something long");
    const turnId = (await first.waitFor(() => first.ofType("assistant.delta")[0], "the first text")).turnId;
    const seen = first.lastId;
    await first.drop();
    await p.stop();

    // The panel comes back on the same address, with the same database.
    panel = await startPanel(database, s.daemon.paths.socketPath, p.port);
    const second = new ChatStream(panel);
    streams.push(second);
    await second.open({ header: seen });
    await second.waitFor(() => second.ofType("turn.finished")[0], "the turn to finish");

    expect(buildScreenText([...first.events, ...second.events], turnId)).toBe(LONG_ANSWER);
    // The assistant ran the turn once, whatever the panel did.
    expect(s.claude.spawns()).toHaveLength(1);
    const history = (await new PanelClient(panel).history()).body.messages;
    expect(history.map((m) => m.role)).toEqual(["owner", "assistant"]);
  });

  it("Given the assistant restarts, then the screen shows no connection, recovers by itself, and the history is still there", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: "Before the restart." } }] });
    await client.send("one");
    await stream.waitFor(() => stream.ofType("turn.finished")[0], "the first turn");
    const home = s.home;

    // The assistant goes away and comes back on the same state directory (and the same socket).
    await s.daemon.stop();
    await stream.waitFor(
      () => stream.others.some((e) => "connected" in e && e.connected === false),
      "chat.connection to say there is no connection",
      15_000,
    );
    stack = await startStack({}, home);
    stack.claude.setScenario({ default: [{ say: { text: "After the restart." } }] });
    await stream.waitFor(
      () => {
        const last = [...stream.others].reverse().find((e) => "connected" in e);
        return last !== undefined && "connected" in last && last.connected === true;
      },
      "chat.connection to say it is back",
      30_000,
    );

    const history = (await client.history()).body.messages;
    expect(history.map((m) => m.text)).toEqual(["one", "Before the restart."]);
    await client.send("two");
    await stream.waitFor(
      () => stream.ofType("turn.finished").length >= 2,
      "the turn after the restart",
      15_000,
    );
    expect((await client.history()).body.messages.at(-1)?.text).toBe("After the restart.");
  }, 60_000);
});
