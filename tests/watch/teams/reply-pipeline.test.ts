/**
 * The Teams reply card behind the assistant pipeline gates, wired the way the daemon wires it (`ownerIntents.match`
 * for the digit, `ownerCards.matchQuoted` and `ownerCards.answer` with the interpreter): only the owner's own message
 * in the self chat reaches the card; a forwarded message (another person's text) saying "1" or "send it" never
 * approves anything, nor reaches the interpreter.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CardBrief, parseCardVerdict } from "../../../src/agent/cards/interpreter.js";
import { ProcessTeamsClient } from "../../../src/watch/teams/client.js";
import { TeamsReplyCards } from "../../../src/watch/teams/reply-cards.js";
import { SqliteTeamsReplyStore } from "../../../src/watch/teams/reply-store.js";
import { candidate, createHarness } from "../../agent/pipeline/helpers.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { createFakeTeams, type FakeTeams } from "../../helpers/fake-teams-cli.js";

const CAROL = "19:carol-1a1@unq.gbl.spaces";
const DRAFT = "Hi Carol, agreed.";
/** The pipeline harness messages have the instant 1_799_999_999_000; the card goes out before them. */
const CARD_AT = 1_799_999_990_000;

let dir: string;
let db: DatabaseSync;
let fake: FakeTeams;
let cards: TeamsReplyCards;
let cardMessageId: string;
let interpreted: string[];

function pipeline() {
  return createHarness({
    deps: {
      ownerIntents: { match: (text, owner) => cards.matchDigit(text, 0, owner) },
      ownerCards: {
        hasOpen: () => cards.count() > 0,
        matchQuoted: (text, quoted) => cards.matchQuoted(text, quoted),
        answer: async (input) => {
          interpreted.push(input.text);
          const briefs: CardBrief[] = cards.briefs().map((b) => ({ id: b.id, kind: "teams_reply" }));
          // What the tool-less model would say for "send it": yes to the only open card.
          const verdict = parseCardVerdict(`{"card":"${briefs[0]?.id}","choice":"yes"}`, briefs);
          if (verdict.kind !== "answer" || verdict.choice.kind !== "yes")
            return { handled: false, reply: null };
          return {
            handled: true,
            reply: await cards.answerInterpreted(verdict.card.id, verdict.choice, input, 0),
          };
        },
      },
    },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "teams-reply-pipeline-"));
  db = new DatabaseSync(join(dir, "agent.sqlite"));
  fake = createFakeTeams({ runs: { send: [{ steps: [{ stdout: "sent\n" }] }] } });
  interpreted = [];
  const clock = new FakeClock(CARD_AT);
  cards = new TeamsReplyCards({
    store: new SqliteTeamsReplyStore(db),
    sender: {
      sendSelfText: async ({ messageId }) => {
        cardMessageId = messageId;
        return { id: messageId, timestamp: CARD_AT, outcome: "sent" };
      },
    },
    teams: new ProcessTeamsClient({ command: fake.command, env: fake.envSource }),
    clock,
    lastSelfOutputBefore: () => cardMessageId,
  });
  await cards.open({
    jobId: "wch_1",
    jobName: "Acme Project",
    account: "work",
    chatId: CAROL,
    label: "Carol",
    kind: "person",
    draft: DRAFT,
    burst: { firstAt: CARD_AT - 60_000, lastAt: CARD_AT, count: 1 },
  });
});

afterEach(() => {
  db.close();
  fake.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const sends = () => fake.calls().filter((c) => c.command === "send");

describe("Teams reply card behind the pipeline gates", () => {
  it.each(["1", "send it", "yes"])(
    "given an open card, when a forwarded message says %s, then nothing is sent and the interpreter never sees it",
    async (text) => {
      const h = pipeline();
      h.runner.enqueue({ text: "ok" });
      await (await h.send(candidate({ text, forwarded: true }))).done;
      await h.drain();
      expect(sends()).toHaveLength(0);
      expect(interpreted).toEqual([]);
      expect(cards.count()).toBe(1);
    },
  );

  it("given an open card, when the owner answers 1 in his chat, then the text goes once and no assistant run starts", async () => {
    const h = pipeline();
    await (await h.send(candidate({ text: "1" }))).done;
    await h.drain();
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT]);
    expect(h.reply.texts()).toEqual(["Sent on Teams (Carol)."]);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("given an open card, when the owner quotes it with a text too long for the interpreter, then he gets one line, nothing is sent and no assistant run starts", async () => {
    const h = pipeline();
    const long = `Change everything: ${"explain the project context calmly. ".repeat(10)}`;
    await (await h.send(candidate({ text: long, quotedMessageId: cardMessageId }))).done;
    await h.drain();
    expect(sends()).toHaveLength(0);
    expect(interpreted).toEqual([]);
    expect(h.runner.requests).toHaveLength(0);
    expect(h.reply.texts()).toEqual([
      expect.stringContaining("Text too long for me to read as an adjustment"),
    ]);
    expect(cards.count()).toBe(1);
  });

  it("given an open card, when the owner writes 'send it', then the card interpreter decides and the text goes once", async () => {
    const h = pipeline();
    await (await h.send(candidate({ text: "send it" }))).done;
    await h.drain();
    expect(interpreted).toEqual(["send it"]);
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT]);
  });
});
