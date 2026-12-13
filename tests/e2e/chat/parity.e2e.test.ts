/**
 * AC-C-02 (the same request gives the same work on WhatsApp and in the chat) and AC-C-25 (the subject on screen reaches
 * the turn), against the real assistant and the real panel, with the fake `claude`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMongoRepositories } from "../../../packages/panel/src/store/index.js";
import { seedSubject } from "../../../packages/panel/tests/helpers/seed-subjects.js";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { ChatStream, PanelClient } from "./panel-client.js";
import {
  approvalCardOnPhone,
  approvalsOf,
  OTHER_JID,
  type Panel,
  plain,
  type Stack,
  startPanel,
  startStack,
  tracesOf,
  waitFor,
  waitForAsync,
} from "./stack.js";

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

async function boot() {
  stack = await startStack();
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  stream = new ChatStream(panel);
  await stream.open();
  return { stack, panel, stream, client: new PanelClient(panel) };
}

/** The request of the parity test: one read tool, a message, a tool that needs the owner's approval, and an answer. */
const REPORT = {
  match: "status report",
  steps: [
    { tool: { name: "mcp__wa__wa_status", input: {}, output: "connected" } },
    { say: { text: "Checking first.\n\n- connection is up\n- nothing pending", chunks: 5, chunkMs: 20 } },
    { approve: { name: "mcp__wa__wa_send_text", input: { chat: OTHER_JID, text: "running late" } } },
    { say: { text: "Message {{approval}}." } },
  ],
};

describe("AC-C-02: the same request on WhatsApp and in the chat", () => {
  it("Given the same scripted request on each channel, when the owner approves on each, then the tools, the approvals and the final text are equal", async () => {
    const { stack: s, client } = await boot();
    s.claude.setScenario({ rules: [REPORT] });

    // WhatsApp first: the owner types the request, the card comes to the phone and the owner answers it there.
    s.typeOnPhone("send me a status report please");
    const card = await approvalCardOnPhone(s);
    // The answer must be later than the request (clock tolerance): the owner answers from the phone.
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.typeOnPhone("1", { quotedMessageId: card.id });
    const waDone = await waitForAsync(
      async () => (await tracesOf(s)).find((run) => run.status === "ok"),
      "the WhatsApp run to complete",
    );
    const waAnswer = await waitFor(
      () => s.phoneTexts().find((text) => plain(text).includes("message allowed")),
      "the WhatsApp answer",
    );

    // The chat: same words, the card is a button.
    expect((await client.send("send me a status report please")).status).toBe(202);
    const requested = await stream?.waitFor(
      () => stream?.ofType("approval.requested")[0],
      "the approval card in the chat",
    );
    expect((await client.decide(requested?.approvalId ?? "", "approve")).status).toBe(200);
    const finished = await stream?.waitFor(
      () => stream?.ofType("turn.finished")[0],
      "the chat turn to finish",
    );
    const chatAnswer =
      (await client.history()).body.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "";

    const runs = await tracesOf(s);
    const webRun = runs.find((run) => run.runId !== waDone.runId && run.status === "ok");
    expect(webRun).toBeDefined();
    // Same tools, same order, same outcomes.
    expect(webRun?.tools.map((tool) => [tool.name, tool.outcome])).toEqual(
      waDone.tools.map((tool) => [tool.name, tool.outcome]),
    );
    // Same approvals: one send to the third party, approved, on each channel.
    const approvals = await approvalsOf(s);
    expect(approvals.map((row) => [row.toolName, row.status])).toEqual([
      ["mcp__wa__wa_send_text", "approved"],
      ["mcp__wa__wa_send_text", "approved"],
    ]);
    // Same final text once the formatting of each channel is taken away.
    expect(plain(chatAnswer)).toBe(plain(waAnswer));
    expect(finished?.turnId).toBeTruthy();
  });
});

describe("AC-C-25: the subject open on the screen", () => {
  it("Given a subject on screen, when a message is sent with it, then the turn gets it as context; without it, none", async () => {
    const { stack: s, client } = await boot();
    const subject = await seedSubject(database.db, {
      title: "Quarterly plan",
      status: "open",
      sessions: [],
      createdBy: "owner",
      at: Date.now(),
    });
    s.claude.setScenario({ default: [{ say: { text: "Noted." } }] });

    expect((await client.send("what is next here?", { subjectId: subject.id })).status).toBe(202);
    await stream?.waitFor(() => stream?.ofType("turn.finished")[0], "the first turn");
    expect((await client.send("and one more thing")).status).toBe(202);
    await stream?.waitFor(() => (stream?.ofType("turn.finished").length ?? 0) >= 2, "the second turn");

    const [withSubject, without] = s.claude.spawns();
    expect(withSubject?.prompt).toContain("<screen_subject>");
    expect(withSubject?.prompt).toContain(subject.id);
    expect(without?.prompt).not.toContain("<screen_subject>");
  });
});

describe("pending items the owner points at while typing", () => {
  it("Given two pending items, when a message references both, then the turn names them with the panel's titles and marks the one the assistant wrote as unverified", async () => {
    const { stack: s, client } = await boot();
    const repos = await createMongoRepositories(database.db);
    const subject = await seedSubject(database.db, {
      title: "Kitchen renovation",
      status: "open",
      sessions: [],
      createdBy: "owner",
      at: Date.now(),
    });
    const pending = (title: string, createdBy: "owner" | "agent", detail?: string) => ({
      subjectId: subject.id,
      kind: "note" as const,
      at: Date.now(),
      summary: title,
      sessions: [],
      pending: {
        title,
        status: "open" as const,
        openedAt: Date.now(),
        doneAt: null,
        doneBy: null,
        ...(detail === undefined ? {} : { detail, detailBy: "assistant" as const }),
      },
      source: { type: "agent" as const },
      viewId: null,
      createdBy,
    });
    const ownerMade = await repos.events.insert(pending("Call the carpenter", "owner"));
    const assistantMade = await repos.events.insert(
      pending("Choose the countertop", "agent", "Suggested answer: take the stone one."),
    );
    s.claude.setScenario({ default: [{ say: { text: "Noted." } }] });

    const sent = await client.send("decide these two", {
      subjectId: subject.id,
      // The browser's titles are not trusted: the panel's record decides what the turn is told.
      pendingRefs: [
        { eventId: ownerMade.id, title: "forged title one" },
        { eventId: assistantMade.id, title: "forged title two" },
      ],
    });
    expect(sent.status).toBe(202);
    await stream?.waitFor(() => stream?.ofType("turn.finished")[0], "the turn to finish");

    const prompt = s.claude.spawns()[0]?.prompt ?? "";
    expect(prompt).toContain("<referenced_pending>");
    expect(prompt).toContain("Call the carpenter");
    expect(prompt).toContain("Choose the countertop");
    expect(prompt).not.toContain("forged title");
    expect(prompt).toContain(ownerMade.id);
    expect(prompt).toContain(assistantMade.id);
    // Each item says whether its title is the owner's own words; the one the assistant wrote is not.
    const block = prompt.slice(
      prompt.indexOf("<referenced_pending>"),
      prompt.indexOf("</referenced_pending>"),
    );
    const line = (id: string): string => block.split("\n").find((l) => l.includes(id)) ?? "";
    expect(line(ownerMade.id)).not.toBe(line(assistantMade.id));
    // The panel's own record of the item travels with it: the detail the assistant attached reaches the turn as
    // labeled data, right under the line of that item.
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes(assistantMade.id));
    const under = lines.slice(at + 1, at + 8).join("\n");
    expect(under).toContain("Suggested answer: take the stone one.");
    expect(under).toContain("not verified");
    expect(block).toContain("indented lines under an item");
  });
});
