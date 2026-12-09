/**
 * Teams reply suggestion in the suggestion pipeline: pack built from the messages read on the spot, the same checks
 * and the same fixed notice; a card only when there is a draft. Redoing the draft with the owner's adjustment uses
 * the same run, and his words count as a source.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SuggestRunner } from "../../../src/watch/suggest.js";
import type { TeamsMessageView } from "../../../src/watch/teams/contract.js";
import type { TeamsReplyOpen } from "../../../src/watch/teams/reply-cards.js";
import {
  buildTeamsContextPack,
  redraftTeamsReply,
  runTeamsSuggestion,
  type TeamsSuggestPorts,
} from "../../../src/watch/teams/reply-suggest.js";
import type { ChatBurst, WatchJob, WatchTarget } from "../../../src/watch/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { spec } from "../helpers.js";
import {
  ACCOUNT,
  CHAT_CAROL,
  CHAT_GROUP,
  FakeTeamsClient,
  REF_CAROL,
  REF_GROUP,
  type TempWatchDb,
  tempWatchDb,
} from "../teams-helpers.js";

const MIN = 60_000;
let clock: FakeClock;
let temp: TempWatchDb;
let teams: FakeTeamsClient;
let sent: string[];
let cards: TeamsReplyOpen[];
let prompts: string[];

function scripted(outputs: string[]): SuggestRunner {
  return {
    run: async (prompt) => {
      prompts.push(prompt);
      return {
        ok: true,
        text: outputs[Math.min(prompts.length - 1, outputs.length - 1)] ?? "",
        runId: `r${prompts.length}`,
      };
    },
  };
}

function ports(runner: SuggestRunner): TeamsSuggestPorts {
  return {
    teams,
    runner,
    send: async (text) => {
      sent.push(text);
    },
    now: () => clock.now(),
    teamsReply: {
      open: async (input) => {
        cards.push(input);
        return true;
      },
    },
    fileScope: () => ({ roots: [], isDenied: () => false }),
  };
}

function setup(kind: "person" | "group" = "person"): {
  job: WatchJob;
  target: WatchTarget;
  burst: ChatBurst;
} {
  const store = temp.open().store;
  const ref = kind === "person" ? REF_CAROL : REF_GROUP;
  const job = store.createJob(
    spec({
      name: "Acme Project",
      action: "suggest_reply",
      debounceSec: 30,
      ownerGraceSec: 0,
      targets: [
        kind === "person"
          ? { chatJid: ref, label: "Carol", kind: "person" }
          : { chatJid: ref, label: "Project", kind: "group", groupMode: "all" },
      ],
    }),
    "owner_cli",
    clock.now(),
  );
  const target = store.targets(job.id)[0] as WatchTarget;
  const at = clock.now();
  return {
    job,
    target,
    burst: {
      jobId: job.id,
      chatJid: ref,
      firstSeq: 1,
      lastSeq: 1,
      firstAt: at,
      lastAt: at,
      count: 1,
      dueAt: at,
      deferred: false,
    },
  };
}

function msg(chatId: string, over: Partial<TeamsMessageView>): void {
  teams.add(chatId, {
    id: `m${Math.random()}`,
    at: clock.now(),
    author: "Carol Souza",
    fromSelf: false,
    text: "hi",
    ...over,
  });
}

// The keys are the model's wire format (`parseSuggestion` in `src/watch/suggest.ts`).
const suggestion = (draft: string, sources = ["M2"]) =>
  JSON.stringify({
    summary: "They asked for a reply.",
    draft: draft,
    basis: [{ excerpt: draft, sources: sources }],
    gaps: [],
    confidence: "high",
  });

beforeEach(() => {
  clock = new FakeClock(new Date(2026, 11, 8, 10, 0).getTime());
  temp = tempWatchDb();
  teams = new FakeTeamsClient();
  sent = [];
  cards = [];
  prompts = [];
});

afterEach(() => temp.cleanup());

describe("Teams suggestion", () => {
  it("given a group burst and earlier owner messages, when the pack is built, then authors label the messages, the owner is 'you' and older owner replies become R items", async () => {
    const { job, target, burst } = setup("group");
    const newestFirst: TeamsMessageView[] = [
      { id: "3", at: clock.now(), author: "Dani", fromSelf: false, text: "Can you look at the deploy?" },
      { id: "2", at: clock.now() - 10 * MIN, author: "Me", fromSelf: true, text: "I shipped it yesterday." },
      ...Array.from({ length: job.context.messages }, (_, i) => ({
        id: `old${i}`,
        at: clock.now() - (60 + i) * MIN,
        author: i === job.context.messages - 1 ? "Me" : "Dani",
        fromSelf: i === job.context.messages - 1,
        text: i === job.context.messages - 1 ? "My old reply" : "old",
      })),
    ];

    const pack = await buildTeamsContextPack(
      job,
      target,
      burst,
      newestFirst,
      ports(scripted([])),
      clock.now(),
    );

    const last = pack.items.filter((i) => i.kind === "message").at(-1);
    expect(last).toMatchObject({ label: "Dani 10:00", inBurst: true, text: "Can you look at the deploy?" });
    expect(pack.items.find((i) => i.text === "I shipped it yesterday.")?.label).toMatch(/^you /);
    expect(pack.items.find((i) => i.id === "R1")?.text).toBe("My old reply");
    expect(pack.burstIds).toEqual([last?.id]);
  });

  it("given a grounded draft, when the burst fires, then the owner gets the Teams notice with the suggestion and a card opens with exactly the draft", async () => {
    const { job, target, burst } = setup();
    msg(CHAT_CAROL, { text: "Good morning", fromSelf: true, at: clock.now() - MIN });
    msg(CHAT_CAROL, { text: "Can you get back to me?" });

    const out = await runTeamsSuggestion(
      { job, target, burst },
      { account: ACCOUNT, chatId: CHAT_CAROL },
      ports(scripted([suggestion("Hi Carol, I will get back to you shortly.")])),
    );

    expect(out.outcome).toBe("suggested");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Teams · Carol (conversation)");
    expect(sent[0]).toContain('"Can you get back to me?"');
    expect(sent[0]).toContain("Hi Carol, I will get back to you shortly.");
    expect(cards).toEqual([
      expect.objectContaining({
        account: ACCOUNT,
        chatId: CHAT_CAROL,
        label: "Carol",
        kind: "person",
        draft: "Hi Carol, I will get back to you shortly.",
      }),
    ]);
  });

  it("given a draft with an invented number, when it stays after the retry, then the card shows it marked [confirm]", async () => {
    const { job, target, burst } = setup();
    msg(CHAT_CAROL, { text: "When will it be ready?" });

    await runTeamsSuggestion(
      { job, target, burst },
      { account: ACCOUNT, chatId: CHAT_CAROL },
      ports(scripted([suggestion("It will be ready on the 15th.", ["M1"])])),
    );

    expect(prompts).toHaveLength(2);
    expect(cards[0]?.draft).toContain("[confirm]");
  });

  it.each([
    [
      "the read fails",
      () => {
        teams.failWith = Object.assign(new Error("boom"), { code: "NOT_LOGGED_IN" });
      },
    ],
    ["nothing of the burst comes back", () => msg(CHAT_CAROL, { text: "stale", at: clock.now() - 60 * MIN })],
  ])(
    "given %s, when the burst fires, then the owner gets the fixed notice, no model runs and no card opens",
    async (_name, arrange) => {
      const { job, target, burst } = setup();
      arrange();

      const out = await runTeamsSuggestion(
        { job, target, burst },
        { account: ACCOUNT, chatId: CHAT_CAROL },
        ports(scripted([])),
      );

      expect(out.outcome).toBe("suggest_fallback");
      expect(sent[0]).toContain("I could not read the text right now");
      expect(prompts).toEqual([]);
      expect(cards).toEqual([]);
    },
  );

  it("given an answer out of format twice, when the burst fires, then the owner gets the fixed Teams notice and no card", async () => {
    const { job, target, burst } = setup();
    msg(CHAT_CAROL, { text: "hi?" });

    const out = await runTeamsSuggestion(
      { job, target, burst },
      { account: ACCOUNT, chatId: CHAT_CAROL },
      ports(scripted(["not json", "nor this"])),
    );

    expect(out.outcome).toBe("suggest_fallback");
    expect(sent[0]).toContain("Teams · Carol (conversation)");
    expect(sent[0]).toContain("I could not suggest a reply safely");
    expect(cards).toEqual([]);
  });

  it("given a card that could not be opened, when the burst fires, then the owner is told nothing can go from here", async () => {
    const { job, target, burst } = setup();
    msg(CHAT_CAROL, { text: "hi?" });
    const p = { ...ports(scripted([suggestion("Hi!", ["M1"])])), teamsReply: { open: async () => false } };

    await runTeamsSuggestion({ job, target, burst }, { account: ACCOUNT, chatId: CHAT_CAROL }, p);

    expect(sent.at(-1)).toContain("nothing can go out from here");
  });
});

describe("Teams redraft with the owner's adjustment", () => {
  it("given the owner's words with a new time, when the draft is redone, then the prompt carries the previous draft and his words, and his number counts as a source", async () => {
    const { job, burst } = setup();
    const store = temp.open().store;
    msg(CHAT_CAROL, { text: "What time tomorrow?" });

    const out = await redraftTeamsReply(
      {
        jobId: job.id,
        account: ACCOUNT,
        chatId: CHAT_CAROL,
        burst,
        previousDraft: "At 10:00.",
        instruction: "change it to 11:00",
      },
      { job: (id) => store.getJob(id), target: (jobId, chat) => store.target(jobId, chat) },
      REF_CAROL,
      ports(scripted([suggestion("Would 11:00 work?", ["I"])])),
    );

    expect(out).toEqual({ kind: "drafted", draft: "Would 11:00 work?" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("<previous_draft>\nAt 10:00.\n</previous_draft>");
    expect(prompts[0]).toContain("change it to 11:00");
  });

  it("given a deleted watch, when the draft is redone, then it fails and no model runs", async () => {
    const { job, burst } = setup();
    const store = temp.open().store;
    store.setState(job.id, "deleted", null, clock.now());

    const out = await redraftTeamsReply(
      { jobId: job.id, account: ACCOUNT, chatId: CHAT_GROUP, burst, previousDraft: "x", instruction: "y" },
      { job: (id) => store.getJob(id), target: (jobId, chat) => store.target(jobId, chat) },
      REF_GROUP,
      ports(scripted([])),
    );

    expect(out).toEqual({ kind: "failed" });
    expect(prompts).toEqual([]);
  });
});
