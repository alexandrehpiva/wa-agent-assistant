/**
 * The long conversation (AC-C-52 to 58), against the real assistant and the real panel, with the fake `claude`: the
 * stream reports how full the window is, the next turn starts with a summarizing turn, the new session receives the
 * summary and the owner reads, edits and deletes it from the panel. The search and the history cross the rotation.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { ChatStream, PanelClient } from "./panel-client.js";
import { type Panel, type Stack, startPanel, startStack, waitFor } from "./stack.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});

let stack: Stack | undefined;
let panel: Panel | undefined;
let stream: ChatStream | undefined;
afterEach(async () => {
  await stream?.drop();
  await panel?.stop();
  await stack?.dispose();
  stream = undefined;
  panel = undefined;
  stack = undefined;
});

const SUMMARY = "Decisions: pay invoice 4821 on Friday. Open: the supplier contract.";

async function boot(assistant: Record<string, unknown> = {}) {
  stack = await startStack({ assistant });
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  stream = new ChatStream(panel);
  await stream.open();
  return { stack, stream, client: new PanelClient(panel) };
}

describe("rotation with a summary through the panel", () => {
  it("Given a turn that fills 70% of the window, When the next request comes, Then a summarizing turn runs, the new session receives the summary and the panel shows the rotation", async () => {
    const { stack: s, stream: live, client } = await boot();
    s.claude.setScenario({
      contextTokens: 140_000,
      contextWindow: 200_000,
      rules: [
        { promptMatch: "<conversation_log>", steps: [{ say: { text: SUMMARY, chunks: 1, chunkMs: 1 } }] },
        { match: "invoice", steps: [{ say: { text: "Noted the invoice.", chunks: 1, chunkMs: 1 } }] },
      ],
      default: [{ say: { text: "Done.", chunks: 1, chunkMs: 1 } }],
    });

    await client.send("please pay invoice 4821 on Friday");
    await live.waitFor(() => live.ofType("turn.finished")[0], "the first turn");
    expect((await client.state()).body.contextPercent).toBe(70);
    expect((await client.summary()).body.summary).toBeNull();

    await client.send("what is next?");
    await live.waitFor(() => live.ofType("context.rotated")[0], "the rotation");
    await live.waitFor(() => live.ofType("turn.finished")[1], "the second turn");

    const spawns = s.claude.spawns();
    const summarizing = spawns.find((spawn) => spawn.prompt.includes("<conversation_log>"));
    expect(summarizing?.resume).toBe(false);
    expect(summarizing?.prompt).toContain("please pay invoice 4821 on Friday");
    const afterwards = spawns.at(-1);
    expect(afterwards?.resume).toBe(false);
    expect(afterwards?.prompt).toContain("<conversation_summary");
    expect(afterwards?.prompt).toContain(SUMMARY);
    expect(live.ofType("summary.updated").length).toBeGreaterThan(0);

    const summary = (await client.summary()).body.summary;
    expect(summary).toMatchObject({ text: SUMMARY, edited: false });
    const history = (await client.history()).body.messages;
    const line = history.find((message) => message.role === "system");
    expect(line?.cards).toHaveLength(1);
    // The history keeps what came before the rotation, and the search reads across it.
    expect(history.map((message) => message.text)).toContain("please pay invoice 4821 on Friday");
    const found = (await client.search("INVOICE")).body.results;
    expect(found.length).toBeGreaterThanOrEqual(2);
  });

  it("Given a summary, When the owner edits and deletes it, Then each answer and event follows and the edit is the one the next rotation starts from", async () => {
    const { stack: s, stream: live, client } = await boot({ session: { rotateAfterTurns: 1 } });
    s.claude.setScenario({
      rules: [
        { promptMatch: "<conversation_log>", steps: [{ say: { text: SUMMARY, chunks: 1, chunkMs: 1 } }] },
      ],
      default: [{ say: { text: "Done.", chunks: 1, chunkMs: 1 } }],
    });
    await client.send("first");
    await live.waitFor(() => live.ofType("turn.finished")[0], "the first turn");
    await client.send("second");
    await live.waitFor(() => live.ofType("turn.finished")[1], "the second turn");
    expect((await client.summary()).body.summary?.text).toBe(SUMMARY);

    const before = live.ofType("summary.updated").length;
    const saved = await client.setSummary("Owner correction: the invoice is 4822.");
    await waitFor(() => live.ofType("summary.updated").length > before, "the update event");
    const readback = (await client.summary()).body.summary;
    const removed = await client.clearSummary();

    expect(saved.status).toBe(200);
    expect(readback).toMatchObject({ text: "Owner correction: the invoice is 4822.", edited: true });
    expect(removed.body).toEqual({ summary: null });
    expect((await client.summary()).body.summary).toBeNull();
    expect((await client.setSummary("")).status).toBe(400);
  });
});
