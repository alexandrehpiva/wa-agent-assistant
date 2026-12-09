/**
 * Approval card for a Teams reply, over a real SQLite file, the fake `teams` as a real child process (records the
 * arguments and the stdin of `send`), a fake clock and a recording self chat that returns the instant of each output
 * (for the rule "the card is the daemon's last output"). Replies in words go through the real card interpreter
 * (`parseCardVerdict`) with the output the model would give.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCardPrompt, type CardBrief, parseCardVerdict } from "../../../src/agent/cards/interpreter.js";
import { ProcessTeamsClient } from "../../../src/watch/teams/client.js";
import {
  type OwnerMessageRef,
  type TeamsRedraftRequest,
  TeamsReplyCards,
  type TeamsReplyOpen,
} from "../../../src/watch/teams/reply-cards.js";
import { SqliteTeamsReplyStore } from "../../../src/watch/teams/reply-store.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import {
  createFakeTeams,
  type FakeTeams,
  type FakeTeamsRun,
  RecordingLogger,
  sendDeniedSteps,
} from "../../helpers/fake-teams-cli.js";

const ACCOUNT = "work";
const CAROL = "19:carol-1a1@unq.gbl.spaces";
const GROUP = "19:team-project@thread.v2";
const DRAFT = "Hi Carol, tomorrow at 10 works.\nRegards";
const MIN = 60_000;
const OK: FakeTeamsRun = { steps: [{ stdout: "sent\n" }] };

let dir: string;
let dbs: DatabaseSync[];
let fake: FakeTeams;
let clock: FakeClock;
let logger: RecordingLogger;
let outputs: { text: string; messageId: string; timestamp: number }[];
let redrafts: TeamsRedraftRequest[];
let redraftAnswer: string | null;
let ownerSeq: number;

function makeCards(opts: { ttlMs?: number } = {}): {
  cards: TeamsReplyCards;
  store: SqliteTeamsReplyStore;
  db: DatabaseSync;
} {
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  dbs.push(db);
  const store = new SqliteTeamsReplyStore(db);
  const cards = new TeamsReplyCards({
    store,
    sender: {
      sendSelfText: async ({ text, messageId }) => {
        outputs.push({ text, messageId, timestamp: clock.now() });
        return { id: messageId, timestamp: clock.now(), outcome: "sent" };
      },
    },
    teams: new ProcessTeamsClient({ command: fake.command, env: fake.envSource, killGraceMs: 100 }),
    clock,
    lastSelfOutputBefore: (owner) =>
      [...outputs].reverse().find((o) => o.timestamp < owner.timestamp)?.messageId ?? null,
    redraft: async (request) => {
      redrafts.push(request);
      return redraftAnswer === null ? { kind: "failed" } : { kind: "drafted", draft: redraftAnswer };
    },
    logger,
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
  });
  cards.start();
  return { cards, store, db };
}

function opening(over: Partial<TeamsReplyOpen> = {}): TeamsReplyOpen {
  return {
    jobId: "wch_1",
    jobName: "Acme Project",
    account: ACCOUNT,
    chatId: CAROL,
    label: "Carol",
    kind: "person",
    draft: DRAFT,
    burst: { firstAt: clock.now() - MIN, lastAt: clock.now(), count: 1 },
    ...over,
  };
}

/** The owner's next message, one second after everything that already went out. */
function owner(): OwnerMessageRef {
  clock.advance(1000);
  ownerSeq += 1;
  return { messageId: `OWNER${ownerSeq}`, timestamp: clock.now() };
}

async function openCard(cards: TeamsReplyCards, over: Partial<TeamsReplyOpen> = {}): Promise<string> {
  expect(await cards.open(opening(over))).toBe(true);
  clock.advance(1000);
  const brief = cards.briefs().at(-1);
  if (!brief) throw new Error("no open card");
  return brief.id;
}

/** Lets the background work finish (redoing the draft and opening the new card). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

const sends = () => fake.calls().filter((c) => c.command === "send");

/** What the interpreter would return for the owner's message, validated by the real parser against the open cards. */
function interpreted(cards: TeamsReplyCards, ownerText: string, modelOutput: (id: string) => string) {
  const briefs: CardBrief[] = cards.briefs().map((b) => ({ id: b.id, kind: "teams_reply" }));
  const prompt = buildCardPrompt(ownerText, briefs);
  const verdict = parseCardVerdict(modelOutput(briefs[0]?.id ?? ""), briefs);
  if (verdict.kind !== "answer") throw new Error(`no verdict: ${verdict.kind}`);
  return { prompt, verdict };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "teams-reply-cards-"));
  dbs = [];
  fake = createFakeTeams({ runs: { send: [OK] } });
  clock = new FakeClock(new Date(2026, 11, 8, 10, 0).getTime());
  logger = new RecordingLogger();
  outputs = [];
  redrafts = [];
  redraftAnswer = "Hi Carol, would 11:00 work?";
  ownerSeq = 0;
});

afterEach(() => {
  for (const db of dbs) if (db.isOpen) db.close();
  fake.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("Teams reply card: the card itself", () => {
  it("given a draft, when the card opens, then the daemon shows account, label, chat tail, kind and the exact text as a JSON string, and nothing is sent", async () => {
    const { cards } = makeCards();
    await openCard(cards);

    const card = outputs.at(-1)?.text ?? "";
    expect(card).toContain("Account work, chat Carol (conversation, id ending in");
    expect(card).toContain(`id ending in ${CAROL.slice(-6)}`);
    expect(card).toContain(JSON.stringify(DRAFT));
    expect(card.split("\n")).not.toContain("Regards");
    expect(card).toContain("Nothing has been sent yet");
    expect(card).toContain("1 sends, 2 does not send, or write the adjustment");
    expect(sends()).toHaveLength(0);
  });

  it("given a group chat, when the card opens, then it warns that the message goes to everyone in the chat", async () => {
    const { cards } = makeCards();
    await openCard(cards, { chatId: GROUP, label: "Project", kind: "group" });
    expect(outputs.at(-1)?.text).toContain("this is a group, the message goes to everyone in this chat");
  });
});

describe("Teams reply card: approval", () => {
  it("given an open card that is the last daemon output, when the owner answers 1, then exactly that text goes once to the right chat", async () => {
    const { cards } = makeCards();
    await openCard(cards);

    const action = cards.matchDigit("1", 0, owner());
    const reply = await action?.();

    expect(reply).toBe("Sent on Teams (Carol).");
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.args).toEqual(["send", "--account", ACCOUNT, "--to", CAROL, "--stdin"]);
    expect(sends()[0]?.stdin).toBe(DRAFT);
  });

  it("given an open card, when the owner writes 'send it' and the card interpreter says yes, then the text goes once", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    const { prompt, verdict } = interpreted(cards, "send it", (card) => `{"card":"${card}","choice":"yes"}`);

    expect(prompt).not.toContain(DRAFT);
    const reply = await cards.answerInterpreted(
      id,
      verdict.choice as { kind: "yes" },
      { text: "send it", ...owner(), quotedMessageId: null },
      0,
    );

    expect(reply).toBe("Sent on Teams (Carol).");
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT]);
  });

  it("given a sent reply, when the owner says 1 or 'send it' again, then nothing is sent a second time", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    await cards.matchDigit("1", 0, owner())?.();

    expect(cards.matchDigit("1", 0, owner())).toBeNull();
    expect(await cards.answer(id, { kind: "yes" })).toContain("already went out");
    expect(sends()).toHaveLength(1);
  });

  it("given an open card, when the owner answers 2, then nothing is sent and the card is closed", async () => {
    const { cards, db } = makeCards();
    const id = await openCard(cards);

    expect(await cards.matchDigit("2", 0, owner())?.()).toBe("All right, I sent nothing on Teams (Carol).");
    expect(await cards.answer(id, { kind: "yes" })).toContain("is no longer open");
    expect(sends()).toHaveLength(0);
    expect(db.prepare("SELECT draft_text FROM watch_teams_replies").get()?.draft_text).toBeNull();
  });

  it("given an open card, when nobody answers for 30 minutes, then it expires with a notice, the text is erased and a late 1 sends nothing", async () => {
    const { cards, db } = makeCards();
    const id = await openCard(cards);

    clock.advance(30 * MIN);

    expect(outputs.at(-1)?.text).toBe(
      "The reply card on Teams (Carol) expired without an answer. I sent nothing.",
    );
    expect(db.prepare("SELECT state, draft_text FROM watch_teams_replies").get()).toEqual({
      state: "expired",
      draft_text: null,
    });
    expect(await cards.answer(id, { kind: "yes" })).toContain("is no longer open");
    expect(sends()).toHaveLength(0);
  });
});

describe("Teams reply card: adjustment", () => {
  it("given an open card, when the owner asks for a change in his words, then nothing is sent, the draft is redone and a NEW card comes with the new text", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    const { verdict } = interpreted(
      cards,
      "change 10:00 to 11:00",
      (card) => `{"card":"${card}","choice":"adjust"}`,
    );

    const reply = await cards.answerInterpreted(
      id,
      verdict.choice as { kind: "adjust" },
      { text: "change 10:00 to 11:00", ...owner(), quotedMessageId: null },
      0,
    );
    await settle();

    expect(reply).toBeNull();
    expect(sends()).toHaveLength(0);
    expect(redrafts).toEqual([
      expect.objectContaining({ previousDraft: DRAFT, instruction: "change 10:00 to 11:00", chatId: CAROL }),
    ]);
    expect(outputs.at(-2)?.text).toContain("I will redo the text with your adjustment");
    expect(outputs.at(-1)?.text).toContain(JSON.stringify("Hi Carol, would 11:00 work?"));
    expect(cards.briefs()).toHaveLength(1);
    expect(cards.briefs()[0]?.id).not.toBe(id);

    clock.advance(1000);
    expect(await cards.matchDigit("1", 0, owner())?.()).toBe("Sent on Teams (Carol).");
    expect(sends().map((c) => c.stdin)).toEqual(["Hi Carol, would 11:00 work?"]);
  });

  it("given an open card, when the owner writes the whole new text, then the new card shows it as he wrote, without the redraft run", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    const ownerText = "send it like this: Hi Carol, I confirm 11:00.";
    const { verdict } = interpreted(
      cards,
      ownerText,
      (card) => `{"card":"${card}","choice":"adjust","text":"Hi Carol, I confirm 11:00."}`,
    );

    const reply = await cards.answerInterpreted(
      id,
      verdict.choice as { kind: "adjust"; text: string },
      { text: ownerText, ...owner(), quotedMessageId: null },
      0,
    );

    expect(reply).toBeNull();
    expect(redrafts).toEqual([]);
    expect(outputs.at(-1)?.text).toContain(JSON.stringify("Hi Carol, I confirm 11:00."));
    expect(sends()).toHaveLength(0);
  });

  it("given an interpreter text that is not literally in the owner's message, when applied, then it is ignored and the draft is redone by the run instead", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);

    await cards.answerInterpreted(
      id,
      { kind: "adjust", text: "Text invented by the model" },
      { text: "make it shorter", ...owner(), quotedMessageId: null },
      0,
    );
    await settle();

    expect(redrafts).toHaveLength(1);
    expect(outputs.map((o) => o.text).join("\n")).not.toContain("Text invented by the model");
  });

  it("given a redraft that fails, when the owner adjusts, then nothing is sent and he is told to answer in Teams", async () => {
    redraftAnswer = null;
    const { cards } = makeCards();
    const id = await openCard(cards);

    await cards.answer(id, { kind: "adjust", instruction: "more formal" });
    await settle();

    expect(outputs.at(-1)?.text).toContain("I could not redo the text on Teams (Carol) safely");
    expect(cards.briefs()).toEqual([]);
    expect(sends()).toHaveLength(0);
  });
});

describe("Teams reply card: the answer must be tied to the right card", () => {
  it("given two open cards, when the owner answers a bare 1, then nothing is sent and he is asked to quote; quoting the second sends only its text to its chat", async () => {
    const { cards } = makeCards();
    await openCard(cards);
    await openCard(cards, {
      chatId: GROUP,
      label: "Project",
      kind: "group",
      draft: "Folks, I will follow up tomorrow.",
    });
    const groupCard = outputs.at(-1)?.messageId as string;

    expect(await cards.matchDigit("1", 0, owner())?.()).toContain("2 requests are waiting for your reply");
    expect(sends()).toHaveLength(0);

    expect(await cards.matchQuoted("1", groupCard)?.()).toBe("Sent on Teams (Project).");
    expect(sends()).toHaveLength(1);
    expect(sends()[0]?.args).toContain(GROUP);
    expect(sends()[0]?.stdin).toBe("Folks, I will follow up tomorrow.");
  });

  it("given another daemon output after the card, when the owner answers a bare 1 or words, then nothing is sent and he is asked to quote", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    outputs.push({ text: "[Watch] another notice", messageId: "OTHER", timestamp: clock.now() });

    expect(await cards.matchDigit("1", 0, owner())?.()).toContain("Reply by quoting the card");
    expect(
      await cards.answerInterpreted(
        id,
        { kind: "yes" },
        { text: "send it", ...owner(), quotedMessageId: null },
        0,
      ),
    ).toContain("Reply by quoting the card");
    expect(sends()).toHaveLength(0);
  });

  it("given an owner message stamped before the card, when it is read as an answer, then it does not count", async () => {
    const { cards } = makeCards();
    const early = { messageId: "EARLY", timestamp: clock.now() - 5000 };
    await openCard(cards);

    expect(await cards.matchDigit("1", 0, early)?.()).toContain("Reply by quoting the card");
    expect(sends()).toHaveLength(0);
  });

  it("given another kind of card open in the daemon, when the owner answers a bare 1, then nothing is sent", async () => {
    const { cards } = makeCards();
    await openCard(cards);
    expect(await cards.matchDigit("1", 1, owner())?.()).toContain("2 requests are waiting for your reply");
    expect(sends()).toHaveLength(0);
  });

  it("given a closed card, when the owner quotes it with 1, then it is not a Teams answer and nothing is sent", async () => {
    const { cards } = makeCards();
    await openCard(cards);
    const oldCard = outputs.at(-1)?.messageId as string;
    await cards.matchDigit("2", 0, owner())?.();

    expect(cards.matchQuoted("1", oldCard)).toBeNull();
    expect(cards.isCardMessage("whatever", oldCard)).toBe(false);
    expect(sends()).toHaveLength(0);
  });

  it("given an interpreter verdict for a card id that is not open, when parsed, then nothing is decided", async () => {
    const { cards } = makeCards();
    await openCard(cards);
    const briefs: CardBrief[] = cards.briefs().map((b) => ({ id: b.id, kind: "teams_reply" }));
    expect(parseCardVerdict('{"card":"t00000000","choice":"yes"}', briefs)).toEqual({ kind: "none" });
    expect(parseCardVerdict('{"card":"t00000000","choice":"adjust","text":"x"}', [])).toEqual({
      kind: "none",
    });
  });
});

describe("Teams reply card: send outcomes decided by code", () => {
  it("given a chat outside the Teams CLI's approved list, when the owner says 1, then he gets the exact allow command, nothing is approved by the daemon, and the same draft can be sent after he approves", async () => {
    fake.setScenario({
      runs: {
        send: [
          {
            steps: sendDeniedSteps(
              "target_not_approved",
              `approve it first with: teams allow add '${CAROL}'`,
            ),
          },
          OK,
        ],
      },
    });
    const { cards } = makeCards();
    await openCard(cards);
    const card = outputs.at(-1)?.messageId as string;

    const reply = (await cards.matchDigit("1", 0, owner())?.()) ?? "";

    expect(reply).toContain("is not on the Teams CLI's approved list yet");
    expect(reply).toContain(`teams allow add '${CAROL}' --account ${ACCOUNT}`);
    expect(fake.calls().map((c) => c.command)).toEqual(["send"]);
    expect(cards.briefs()).toHaveLength(1);

    expect(await cards.matchQuoted("1", card)?.()).toBe("Sent on Teams (Carol).");
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT, DRAFT]);
  });

  it.each([
    ["send_disabled", sendDeniedSteps("send_disabled"), "sending is turned off"],
    [
      "rate_limited",
      [{ stderr: "error RATE_LIMITED: Hourly send limit reached.\nreason: rate_limited\n" }, { exit: 1 }],
      "hourly send limit",
    ],
    ["NOT_LOGGED_IN", [{ stderr: "error NOT_LOGGED_IN: login\n" }, { exit: 1 }], "the Teams login"],
  ] as const)(
    "given the Teams CLI refuses with %s, when the owner says 1, then he gets a fixed notice and there is no retry",
    async (_name, steps, expected) => {
      fake.setScenario({ runs: { send: [{ steps: [...steps] }, OK] } });
      const { cards } = makeCards();
      const id = await openCard(cards);

      expect(await cards.matchDigit("1", 0, owner())?.()).toContain(expected);
      expect(await cards.answer(id, { kind: "yes" })).toContain("is no longer open");
      expect(sends()).toHaveLength(1);
    },
  );

  it("given a failure that may have happened after the send, when the owner says 1, then he is told the result is uncertain and nothing is sent again", async () => {
    fake.setScenario({
      runs: { send: [{ steps: [{ stderr: "error BACKEND_ERROR: socket hang up\n" }, { exit: 1 }] }, OK] },
    });
    const { cards } = makeCards();
    const id = await openCard(cards);
    const card = outputs.at(-1)?.messageId as string;

    expect(await cards.matchDigit("1", 0, owner())?.()).toContain(
      "I don't know whether the reply on Teams (Carol) went out",
    );
    expect(cards.matchQuoted("1", card)).toBeNull();
    expect(await cards.answer(id, { kind: "yes" })).toContain("is no longer open");
    expect(sends()).toHaveLength(1);
  });
});

describe("Teams reply card: restart", () => {
  it("given a card opened before a restart, when the owner answers 1 to the new daemon over the same database, then the text goes once", async () => {
    const first = makeCards();
    await openCard(first.cards);
    first.cards.stop();
    first.db.close();

    const second = makeCards();
    expect(await second.cards.matchDigit("1", 0, owner())?.()).toBe("Sent on Teams (Carol).");
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT]);
  });

  it("given a send cut by a restart, when the daemon starts again, then the owner is told it is uncertain and it is never resent", async () => {
    const first = makeCards();
    const id = await openCard(first.cards);
    first.store.claimSend(id, clock.now());
    first.cards.stop();
    first.db.close();

    const second = makeCards();

    expect(outputs.at(-1)?.text).toContain("the daemon stopped in the middle of sending");
    expect(await second.cards.answer(id, { kind: "yes" })).toContain("is no longer open");
    expect(sends()).toHaveLength(0);
  });

  it("given a card that expired while the daemon was off, when it starts, then the card expires with a notice and sends nothing", async () => {
    const first = makeCards();
    const id = await openCard(first.cards);
    first.cards.stop();
    first.db.close();
    clock.set(clock.now() + 31 * MIN);

    const second = makeCards();

    expect(outputs.at(-1)?.text).toContain("expired without an answer");
    expect(await second.cards.answer(id, { kind: "yes" })).toContain("is no longer open");
    expect(sends()).toHaveLength(0);
  });
});

describe("Teams reply card: nothing of the draft in the log", () => {
  it("given a full round (card, adjust, send, refusal), when the logger is read, then it has events and codes only", async () => {
    fake.setScenario({ runs: { send: [{ steps: sendDeniedSteps("send_disabled") }] } });
    const { cards } = makeCards();
    const id = await openCard(cards);
    await cards.answer(id, { kind: "adjust", instruction: "change 10:00 to 11:00" });
    await settle();
    clock.advance(1000);
    await cards.matchDigit("1", 0, owner())?.();

    const dump = logger.dump();
    expect(dump).toContain("teams_reply_card_opened");
    expect(dump).toContain("send_disabled");
    expect(dump).not.toContain("Carol,");
    expect(dump).not.toContain("11:00");
    expect(dump).not.toContain(CAROL);
  });
});

describe("Teams reply card: closed card and configured validity", () => {
  it.each([
    ["yes", { kind: "yes" as const }],
    ["no", { kind: "no" as const }],
    ["adjust", { kind: "adjust" as const }],
  ])(
    "given a card that expired before the interpreter answered, when the %s verdict arrives, then he hears the card is closed (never a count of 0 pending) and nothing is sent",
    async (_name, choice) => {
      const { cards } = makeCards();
      const id = await openCard(cards);
      clock.advance(31 * MIN);

      const reply = await cards.answerInterpreted(
        id,
        choice,
        { text: "go ahead", ...owner(), quotedMessageId: null },
        0,
      );
      await settle();

      expect(reply).toBe("That Teams card (Carol) is no longer open. I sent nothing through it.");
      expect(reply).not.toContain("requests are waiting");
      expect(sends()).toHaveLength(0);
      expect(redrafts).toEqual([]);
    },
  );

  it("given a card already answered with 1, when a late interpreted yes arrives, then he hears it already went out and it is not sent again", async () => {
    const { cards } = makeCards();
    const id = await openCard(cards);
    expect(await cards.matchDigit("1", 0, owner())?.()).toBe("Sent on Teams (Carol).");

    const reply = await cards.answerInterpreted(
      id,
      { kind: "yes" },
      { text: "send it", ...owner(), quotedMessageId: null },
      0,
    );

    expect(reply).toBe("That reply already went out on Teams (Carol); I will not send it again.");
    expect(sends()).toHaveLength(1);
  });

  it.each([
    [10 * MIN, "Valid for 10 minutes."],
    [60 * MIN, "Valid for 1 hour."],
    [90 * 1000, "Valid for 2 minutes."],
  ])(
    "given a configured validity of %i ms, when the card is sent, then it states that validity",
    async (ttlMs, expected) => {
      const { cards } = makeCards({ ttlMs });

      await openCard(cards);

      expect(outputs.at(-1)?.text).toContain(expected);
      expect(outputs.at(-1)?.text).not.toContain("30 minutes");
    },
  );
});

describe("Teams reply card: adjustment too long for the interpreter", () => {
  it("given an open card, when the owner quotes it with a text longer than the interpreter reads, then he gets one line, nothing is sent and the card stays open", async () => {
    const { cards, store } = makeCards();
    const id = await openCard(cards);
    const cardMessageId = store.get(id)?.cardMessageId ?? "";
    const long = `Change everything: ${"explain the project context calmly. ".repeat(10)}`;

    const reply = await cards.matchQuoted(long, cardMessageId)?.();

    expect(reply).toContain("Text too long for me to read as an adjustment to the Teams card (Carol)");
    expect(reply).toContain("quote the card and answer 2");
    expect(sends()).toHaveLength(0);
    expect(redrafts).toEqual([]);
    expect(cards.briefs().map((b) => b.id)).toEqual([id]);
  });

  it("given an open card, when the owner quotes it with a short free text, then the quoted match leaves it to the card interpreter", async () => {
    const { cards, store } = makeCards();
    const id = await openCard(cards);

    expect(cards.matchQuoted("change 10:00 to 11:00", store.get(id)?.cardMessageId ?? "")).toBeNull();
  });
});
