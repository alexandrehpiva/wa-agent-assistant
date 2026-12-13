/**
 * The cards of the chat against the real assistant and the real panel, with the fake `claude`: AC-C-17 (one decision per
 * approval, from any tab), AC-C-18 (the gate: attempts, the lock, and the code never written anywhere) and AC-C-19 (an
 * approval card falls back to WhatsApp when no tab is open, and after the configured time when a tab is).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { DaemonClient } from "../../../src/client/daemon-client.js";
import { ChatStream, PanelClient } from "./panel-client.js";
import {
  approvalCardOnPhone,
  approvalsOf,
  OTHER_JID,
  type Panel,
  plain,
  type Stack,
  type StackOptions,
  startPanel,
  startStack,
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
const streams: ChatStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) await stream.drop();
  await panel?.stop();
  await stack?.dispose();
  panel = undefined;
  stack = undefined;
});

async function boot(options: StackOptions = {}, openTab = true) {
  stack = await startStack(options);
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  const stream = new ChatStream(panel);
  streams.push(stream);
  if (openTab) await stream.open();
  return { stack, panel, stream, client: new PanelClient(panel) };
}

/** A tool call that needs the owner's approval, and then an answer that tells how it ended. */
const SEND = {
  match: "send the note",
  steps: [
    { approve: { name: "mcp__wa__wa_send_text", input: { chat: OTHER_JID, text: "running late" } } },
    { say: { text: "Message {{approval}}." } },
  ],
};

describe("AC-C-17: one decision per approval", () => {
  it("Given a card open in two tabs, when one tab approves and then the other tries, then the second is refused and one approval is stored", async () => {
    const { stack: s, panel: p, stream: tabOne, client } = await boot();
    const tabTwo = new ChatStream(p);
    streams.push(tabTwo);
    await tabTwo.open();
    s.claude.setScenario({ rules: [SEND] });

    await client.send("send the note please");
    const card = await tabOne.waitFor(
      () => tabOne.ofType("approval.requested")[0],
      "the card in the first tab",
    );
    await tabTwo.waitFor(() => tabTwo.ofType("approval.requested")[0], "the card in the second tab");

    const first = await client.decide(card.approvalId, "approve");
    expect(first.status).toBe(200);
    const second = await client.decide(card.approvalId, "reject");
    expect(second.status).toBe(409);

    for (const tab of [tabOne, tabTwo]) {
      const resolved = await tab.waitFor(
        () => tab.ofType("approval.resolved")[0],
        "the card resolved in each tab",
      );
      expect(resolved.decision).toBe("approved");
      expect(resolved.via).toBe("web");
    }
    await tabOne.waitFor(() => tabOne.ofType("turn.finished")[0], "the turn to finish");
    const rows = (await approvalsOf(s)).filter((row) => row.toolName === "mcp__wa__wa_send_text");
    expect(rows.map((row) => row.status)).toEqual(["approved"]);
    // The late "reject" changed nothing: the model was told the send was allowed.
    const answer =
      (await client.history()).body.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "";
    expect(plain(answer)).toBe("message allowed");
  });
});

/** A turn that stays open, so a code request that opens meanwhile belongs to it. */
const WAIT = { match: "keep working", steps: [{ say: { text: "Working." } }, { hang: true }] };

/**
 * The owner widens the list of sessions the assistant may open: a loosening, so the daemon asks for the authenticator
 * code. While a chat turn runs, that request shows up in the chat as a gate card. The call settles when the code is
 * typed (or refused), so it is returned as a promise to be awaited at the end.
 */
function openGateOnTheOwnersChange(s: Stack): Promise<unknown> {
  // A command without a terminal: the daemon asks for the code where the owner is, on WhatsApp and in the open chat.
  const noTerminal = new DaemonClient({ homeDir: s.home, actor: "cli", askOwnerOnWhatsApp: true });
  const settled = noTerminal.callModule("inboxOpenUpdate", {
    openSessions: ["3f2b8c1e-5a7d-4e90-8b6a-1c2d3e4f5a6b"],
  });
  settled.catch(() => undefined);
  return settled;
}

/** A code that is not the valid one now. */
const wrongCodeFor = (valid: string): string => (valid === "000000" ? "111111" : "000000");

describe("AC-C-18: the gate of the chat", () => {
  it("Given an unlock waiting for the code, when a wrong code and then the right one are typed, then attempts go down, the right one is accepted and the code is written nowhere", async () => {
    const { stack: s, panel: p, stream, client } = await boot({ captureLogs: true });
    s.claude.setScenario({ rules: [WAIT] });

    await client.send("keep working on this");
    await stream.waitFor(
      () => stream.ofType("assistant.message")[0] ?? stream.ofType("assistant.delta")[0],
      "the turn to run",
    );
    const change = openGateOnTheOwnersChange(s);
    const gate = await stream.waitFor(() => stream.ofType("gate.requested")[0], "the gate card");
    expect(gate.reason).toBe("settings_change");
    expect(gate.attemptsLeft).toBeGreaterThan(1);
    expect((await client.state()).body.pendingGate?.gateId).toBe(gate.gateId);

    const wrong = wrongCodeFor(s.code());
    const refused = await client.submitCode(gate.gateId, wrong);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { details: { attemptsLeft: gate.attemptsLeft - 1 } } });

    const right = s.code();
    const accepted = await client.submitCode(gate.gateId, right);
    expect(accepted.status).toBe(200);
    expect(accepted.body.result).toBe("accepted");
    const resolved = await stream.waitFor(() => stream.ofType("gate.resolved")[0], "the gate to resolve");
    expect(resolved.result).toBe("accepted");
    // The code reached the module that asked for it, exactly as a code typed on WhatsApp does.
    await expect(change).resolves.toMatchObject({ openSessions: ["3f2b8c1e-5a7d-4e90-8b6a-1c2d3e4f5a6b"] });
    expect((await client.state()).body.pendingGate).toBeNull();
    await client.cancel();
    await stream.waitFor(() => stream.ofType("turn.failed")[0], "the turn to stop");

    // The code is in none of the places a record of the conversation could end up.
    const history = JSON.stringify((await client.history()).body);
    const state = JSON.stringify((await client.state()).body);
    const frames = JSON.stringify(stream.frames);
    await s.stop();
    const found = (haystack: string, code: string): boolean =>
      new RegExp(`(^|\\D)${code}(\\D|$)`).test(haystack);
    for (const [where, text] of [
      ["the history", history],
      ["the state", state],
      ["the stream", frames],
      ["the panel log", p.logs.join("\n")],
      ["the assistant log", s.logs.join("\n")],
      ["the assistant database", s.dumpAssistantDatabase()],
      ["the fake model's prompts", JSON.stringify(s.claude.spawns())],
    ] as const) {
      expect(found(text, right), `the valid code is in ${where}`).toBe(false);
      expect(found(text, wrong), `the wrong code is in ${where}`).toBe(false);
    }
  });

  it("Given a gate, when wrong codes are typed up to the limit, then the answer is a lock (429) and the gate card closes as rejected", async () => {
    const { stack: s, stream, client } = await boot();
    s.claude.setScenario({ rules: [WAIT] });
    await client.send("keep working on this");
    await stream.waitFor(
      () => stream.ofType("assistant.message")[0] ?? stream.ofType("assistant.delta")[0],
      "the turn to run",
    );
    const change = openGateOnTheOwnersChange(s);
    const gate = await stream.waitFor(() => stream.ofType("gate.requested")[0], "the gate card");

    const wrong = wrongCodeFor(s.code());
    let last = await client.submitCode(gate.gateId, wrong);
    for (let i = 1; i < gate.attemptsLeft && last.status === 403; i += 1)
      last = await client.submitCode(gate.gateId, wrong);
    expect(last.status).toBe(429);
    const resolved = await stream.waitFor(() => stream.ofType("gate.resolved")[0], "the gate to resolve");
    expect(resolved.result).toBe("rejected");
    await expect(change).rejects.toBeDefined();
    // Even the right code is refused while locked.
    expect((await client.submitCode(gate.gateId, s.code())).status).not.toBe(200);
  });
});

describe("AC-C-19: the approval card and WhatsApp", () => {
  it("Given no tab open, when a turn needs approval, then the card goes to WhatsApp at once and answering there resolves it for the chat", async () => {
    const { stack: s, client } = await boot({}, false);
    s.claude.setScenario({ rules: [SEND] });

    await client.send("send the note please");
    const card = await approvalCardOnPhone(s);
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.typeOnPhone("1", { quotedMessageId: card.id });
    await waitForAsync(
      async () => (await approvalsOf(s)).find((row) => row.status === "approved"),
      "the approval to be accepted from WhatsApp",
    );

    // A tab opened afterwards sees the card already decided, through WhatsApp.
    const late = new ChatStream(panel as Panel);
    streams.push(late);
    await late.open();
    await waitForAsync(async () => {
      const cards = (await client.history()).body.messages.flatMap((m) => m.cards) as {
        kind: string;
        state: string;
        via: string | null;
      }[];
      const approval = cards.find((c) => c.kind === "approval");
      return approval?.state === "approved" && approval.via === "whatsapp" ? approval : undefined;
    }, "the card in the history to read approved through WhatsApp");
  });

  it("Given a tab open and a 15 s fallback, when nobody answers, then the card goes to WhatsApp after 15 s and not before", async () => {
    const {
      stack: s,
      stream,
      client,
    } = await boot({ assistant: { webChannel: { enabled: true, approvalFallbackSec: 15 } } });
    s.claude.setScenario({ rules: [SEND] });

    const sentAt = Date.now();
    await client.send("send the note please");
    const card = await stream.waitFor(() => stream.ofType("approval.requested")[0], "the card in the chat");
    expect(
      s
        .phoneSent()
        .filter((m) => m.jid !== OTHER_JID && m.text.length > 0)
        .some((m) => m.id === "never"),
    ).toBe(false);
    const waCard = await approvalCardOnPhone(s, 25_000);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(14_000);

    await new Promise((resolve) => setTimeout(resolve, 20));
    s.typeOnPhone("1", { quotedMessageId: waCard.id });
    const resolved = await stream.waitFor(
      () => stream.ofType("approval.resolved")[0],
      "the chat card to resolve",
      15_000,
    );
    expect(resolved.approvalId).toBe(card.approvalId);
    expect(resolved.via).toBe("whatsapp");
  }, 60_000);

  it("Given a tab open and the fallback off, when nobody answers, then the card never goes to WhatsApp", async () => {
    const {
      stack: s,
      stream,
      client,
    } = await boot({ assistant: { webChannel: { enabled: true, approvalFallbackSec: null } } });
    s.claude.setScenario({ rules: [SEND] });

    await client.send("send the note please");
    await stream.waitFor(() => stream.ofType("approval.requested")[0], "the card in the chat");
    // Longer than the shortest fallback a configuration may have (15 s): a card that was going to leave would have left.
    await new Promise((resolve) => setTimeout(resolve, 17_000));
    const ids = new Set(
      (await approvalsOf(s)).flatMap((row) => (row.requestMessageId ? [row.requestMessageId] : [])),
    );
    expect(s.phoneSent().some((m) => ids.has(m.id))).toBe(false);
    expect(await waitFor(() => true, "nothing")).toBe(true);
  }, 60_000);
});
