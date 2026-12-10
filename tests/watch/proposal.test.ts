import { describe, expect, it } from "vitest";
import type { Contact, GroupInfo } from "../../src/core/types.js";
import { withLocale } from "../../src/i18n/index.js";
import { matchWatchChat } from "../../src/watch/chat.js";
import type { ProposalPorts } from "../../src/watch/proposal.js";
import { parseProposalAnswer, resolveCandidates } from "../../src/watch/proposal.js";
import { WatchService } from "../../src/watch/service.js";
import { ELAINE, GROUP, VINI, watchDb } from "./helpers.js";

const VINI_2 = "5511911112222@s.whatsapp.net";

function contact(jid: string, name: string): Contact {
  return { jid, phone: jid.split("@")[0] ?? null, name, pushName: null, isBusiness: false };
}

function group(jid: string, subject: string): GroupInfo {
  return {
    jid,
    subject,
    description: null,
    ownerJid: null,
    createdAt: null,
    announce: false,
    restrict: false,
    participants: [],
  };
}

function ports(over: Partial<ProposalPorts> = {}): ProposalPorts {
  return {
    listAliases: async () => [],
    searchContacts: async (q) => {
      const all = [
        contact(VINI, "Vincent Atlas"),
        contact(VINI_2, "Vince Academy"),
        contact(ELAINE, "Elaine"),
      ];
      const n = q.toLowerCase();
      return all.filter((c) => (c.name ?? "").toLowerCase().includes(n));
    },
    listGroups: async (q) =>
      [group(GROUP, "Acme internal Atlas")].filter((g) => g.subject.toLowerCase().includes(q.toLowerCase())),
    resolveSession: async (q) =>
      q.includes("Architecture")
        ? { id: "0A1B2C3D-0000-4000-8000-00000000ABCD", name: "Architecture of the Atlas project" }
        : null,
    pathAllowed: async (p) => p.startsWith("/allowed/"),
    ...over,
  };
}

function service(over: Partial<ProposalPorts> = {}) {
  const { store } = watchDb();
  let now = new Date(2026, 10, 24, 10, 0).getTime();
  const cards: string[] = [];
  const svc = new WatchService({
    store,
    now: () => now,
    proposalPorts: ports(over),
    sendCard: async (text) => {
      cards.push(text);
    },
  });
  return { svc, store, cards, advance: (ms: number) => (now += ms) };
}

const ATLAS = {
  name: "Atlas",
  targets: [
    { query: "Vince" },
    { query: "Elaine" },
    { query: "Acme internal", label: "Internal group Acme", kind: "group" as const },
  ],
  action: "suggest_reply" as const,
  debounceMin: 3,
  ownerGraceMin: 3,
  window: "mon-fri 08:00-20:00",
  contextSessions: ["Architecture of the Atlas project"],
};

describe("watch creation card", () => {
  it("Given the owner's request, when the daemon resolves the people, then the card numbers the options with masked numbers and asks for '1, 1, 1'", async () => {
    const { svc, cards } = service();
    const out = await svc.propose(ATLAS, "run_1", true);
    expect(out.ready).toBe(true);
    expect(cards).toEqual([out.card]);
    expect(out.card).toContain(
      "A) Vince: 1) Vincent Atlas (55 11 ****-1234)  2) Vince Academy (55 11 ****-2222)",
    );
    expect(out.card).toContain("B) Elaine: 1) Elaine");
    expect(out.card).toContain('C) Internal group Acme: 1) group "Acme internal Atlas"');
    expect(out.card).toContain('session "Architecture of the Atlas project"');
    expect(out.card).toContain("Mon to Fri, 08:00 to 20:00");
    expect(out.card).toContain('(e.g. "1, 1, 1"). To give up, just tell me.');
    expect(out.card).not.toMatch(/"sim"|"cancela"/);
    // A third party's full number never appears on the card.
    expect(out.card).not.toContain("987651234");
  });

  it("Given the card, when the owner answers '2, 1, 1', then the watch is saved with exactly those chats and the card is closed", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, "run_1", true);
    const reply = svc.answerProposal("2, 1, 1");
    expect(reply).toContain('Watch "Atlas" is active');
    const job = store.findByName("Atlas");
    expect(
      store
        .targets(job?.id ?? "")
        .map((t) => t.chatJid)
        .sort(),
    ).toEqual([VINI_2, ELAINE, GROUP].sort());
    expect(job?.createdBy).toBe("owner_chat");
    expect(job?.context.sessions).toEqual(["0a1b2c3d-0000-4000-8000-00000000abcd"]);
    expect(svc.answerProposal("1, 1, 1")).toBeNull();
  });

  it("Given the card, when the owner answers in words or with the wrong count of numbers, then words go to the model and wrong numbers are explained; nothing is saved", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    expect(svc.answerProposal("yes")).toBeNull();
    expect(svc.answerProposal("1, 1")).toBe(
      "I did not understand the choice: expected 3 picks, one for each (got 2). Answer again with the numbers.",
    );
    expect(svc.answerProposal("1, 3, 1")).toContain("option 3 does not exist for B");
    expect(store.listJobs()).toHaveLength(0);
  });

  it("Given the card, when the owner says 'cancel', then the daemon does not read the word (it goes to the model); a cancel interpreted by the card interpreter closes the card and a later '1, 1, 1' is not an answer", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    expect(svc.answerProposal("Cancel")).toBeNull();
    const card = svc.pendingCard();
    expect(svc.answerCard(card?.id ?? "", { kind: "cancel" })).toEqual({
      ok: true,
      text: 'Cancelled the watch "Atlas". Nothing was saved.',
    });
    expect(svc.answerProposal("1, 1, 1")).toBeNull();
    expect(store.listJobs()).toHaveLength(0);
  });

  it("Given the card, when the owner writes about something else, then it is not an answer and goes to the assistant", async () => {
    const { svc } = service();
    await svc.propose(ATLAS, null, false);
    expect(svc.answerProposal("and that meeting tomorrow?")).toBeNull();
  });

  it("Given a card older than 30 min, when the owner answers, then it is no longer an answer", async () => {
    const { svc, advance } = service();
    await svc.propose(ATLAS, null, false);
    advance(31 * 60_000);
    expect(svc.answerProposal("1, 1, 1")).toBeNull();
  });

  it("Given one target the daemon cannot find, when proposing, then the card says so and nothing is kept to confirm", async () => {
    const { svc } = service();
    const out = await svc.propose({ ...ATLAS, targets: [{ query: "Nonexistent Person" }] }, null, false);
    expect(out.ready).toBe(false);
    expect(out.card).toContain('I found nobody for "Nonexistent Person"');
    expect(svc.answerProposal("1")).toBeNull();
    expect(svc.pendingCard()).toBeNull();
  });

  it("Given a context path outside the allowed roots or an unknown session, when proposing, then it is refused", async () => {
    const { svc } = service();
    await expect(svc.propose({ ...ATLAS, contextPaths: ["/Users/x/.ssh"] }, null, false)).rejects.toThrow(
      /not inside/,
    );
    await expect(svc.propose({ ...ATLAS, contextSessions: ["other"] }, null, false)).rejects.toThrow(
      /no single Claude Code session/,
    );
  });

  it("Given an owner alias and a phone number, when resolving, then the alias comes first and the number is masked", async () => {
    const found = await resolveCandidates(
      "vince",
      ports({ listAliases: async () => [{ alias: "Vince", jid: VINI, createdAt: 0 }] }),
    );
    expect(found[0]).toMatchObject({ chatJid: VINI, display: 'alias "Vince" (55 11 ****-1234)' });
    const byPhone = await resolveCandidates("+55 11 98765-1234", ports());
    expect(byPhone[0]).toMatchObject({ chatJid: VINI, kind: "person" });
  });

  it("Given a name that is both a person and a group, when resolving with kind, then kind group puts the group first, kind person or no kind puts the person first, and the word 'group' in the query changes nothing", async () => {
    const both = ports({
      searchContacts: async () => [contact(VINI, "Atlas Vince")],
      listGroups: async () => [group(GROUP, "Atlas")],
    });
    const order = async (query: string, kind?: "person" | "group") =>
      (await resolveCandidates(query, both, kind)).map((c) => c.kind);
    expect(await order("Atlas", "group")).toEqual(["group", "person"]);
    expect(await order("Atlas", "person")).toEqual(["person", "group"]);
    expect(await order("Atlas")).toEqual(["person", "group"]);
    expect(await order("group Atlas")).toEqual(["person", "group"]);
  });

  it("Given a query with the word 'group', when resolving groups, then the query reaches the group search whole (no word is stripped)", async () => {
    const seen: string[] = [];
    await resolveCandidates(
      "internal group",
      ports({
        listGroups: async (q) => {
          seen.push(q);
          return [];
        },
      }),
      "group",
    );
    expect(seen).toEqual(["internal group"]);
  });

  it("Given free text with digits, when parsed as an answer, then only lists of numbers count", () => {
    const p = {
      base: {} as never,
      sessionNames: [],
      targets: [
        { label: "a", query: "a", candidates: [{ chatJid: VINI, kind: "person" as const, display: "x" }] },
      ],
    };
    expect(parseProposalAnswer("at 10 I will check", p)).toEqual({ kind: "none" });
    expect(parseProposalAnswer("1", p)).toEqual({ kind: "confirm", picks: [1] });
    expect(parseProposalAnswer("ok", p)).toEqual({ kind: "none" });
  });
});

describe("watch commands in the owner's chat", () => {
  it("Given a saved watch, when the owner sends /watches, /watch pause, /watch resume and /watch delete, then the daemon answers each without the model", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    svc.answerProposal("1, 1, 1");

    const list = await matchWatchChat("/watches", svc)?.();
    expect(list).toContain("Atlas");
    expect(await matchWatchChat("/watch pause atlas", svc)?.()).toBe('Paused the watch "Atlas".');
    expect(store.findByName("Atlas")?.state).toBe("paused");
    expect(await matchWatchChat("/watch resume Atlas", svc)?.()).toBe('Resumed the watch "Atlas".');
    expect(await matchWatchChat("/watch delete Atlas", svc)?.()).toBe('Deleted the watch "Atlas".');
    expect(await matchWatchChat("/watch delete Atlas", svc)?.()).toContain("No watch named");
    expect(matchWatchChat("good morning", svc)).toBeNull();
  });
});

describe("watch commands in Portuguese", () => {
  it("Given a saved watch, when the owner sends the old /vigias, /vigia pausa, retoma and apaga commands, then each works and answers in the configured language", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    svc.answerProposal("1, 1, 1");

    expect(await matchWatchChat("/vigias", svc)?.()).toContain("Atlas");
    expect(await matchWatchChat("/vigília pausa atlas", svc)?.()).toBe('Paused the watch "Atlas".');
    expect(store.findByName("Atlas")?.state).toBe("paused");
    await withLocale("pt-BR", async () => {
      expect(await matchWatchChat("/vigia retoma Atlas", svc)?.()).toBe('Retomei a vigília "Atlas".');
      expect(await matchWatchChat("/vigia apaga Atlas", svc)?.()).toBe('Apaguei a vigília "Atlas".');
      expect(await matchWatchChat("/vigia apaga Atlas", svc)?.()).toBe(
        'Não achei vigília chamada "Atlas". Veja os nomes com /vigias.',
      );
    });
  });
});

describe("new triggers on the creation card", () => {
  it("Given a keyword watch on a group, when proposed, then the card states the keywords and the group is not limited to mentions", async () => {
    const { svc } = service();
    const out = await svc.propose(
      {
        name: "Prazos",
        trigger: "keyword",
        keywords: ["prazo", "urgente"],
        action: "notify",
        targets: [{ query: "Acme internal", kind: "group" }],
      },
      null,
      false,
    );
    expect(out.card).toContain('when "prazo", "urgente" arrive');
    expect(out.card).not.toContain("only when they mention you");
  });

  it("Given a daily summary request, when proposed, then the schedule is read from 'mon-fri 18:00' and shown in words", async () => {
    const { svc } = service();
    const out = await svc.propose(
      {
        name: "Resumo",
        trigger: "schedule",
        schedule: "mon-fri 18:00",
        action: "summarize",
        targets: [{ query: "Elaine" }],
      },
      null,
      false,
    );
    expect(out.card).toContain("digest at Mon to Fri at 18:00");
    expect(out.card).toContain("a summary of what was said");
  });

  it("Given a group in the default mode, when proposed, then the card says it only calls on mentions", async () => {
    const { svc } = service();
    const out = await svc.propose(
      { ...ATLAS, targets: [{ query: "Acme internal", kind: "group" }] },
      null,
      false,
    );
    expect(out.card).toContain("only when they mention you or reply to a message of yours");
  });

  it("Given an action that does not fit the trigger, when proposed, then it is refused", async () => {
    const { svc } = service();
    await expect(
      svc.propose(
        {
          name: "X",
          trigger: "schedule",
          schedule: "all 18:00",
          action: "suggest_reply",
          targets: [{ query: "Elaine" }],
        },
        null,
        false,
      ),
    ).rejects.toThrow(/does not fit the trigger/);
  });
});

describe("editing a watch", () => {
  async function created() {
    const ctx = service();
    await ctx.svc.propose(ATLAS, null, false);
    ctx.svc.answerProposal("1, 1, 1");
    return ctx;
  }

  it("Given a watch, when the owner asks by conversation to add a person and change the silence, then the card shows before and after and only '1' applies it", async () => {
    const { svc, store } = await created();
    const out = await svc.proposeEdit(
      { name: "atlas", debounceMin: 5, addTargets: [{ query: "Vince Academy", label: "Vince 2" }] },
      "run_2",
      true,
    );
    expect(out.card).toContain("silence: 5 min (was 3 min)");
    expect(out.card).toContain("add A) Vince 2: 1) Vince Academy (55 11 ****-2222)");
    expect(out.card).toContain("Reply 1 to apply. To give up, just tell me.");
    expect(store.findByName("Atlas")?.debounceSec).toBe(180);
    expect(svc.answerProposal("yes")).toBeNull();
    expect(svc.answerProposal("1")).toContain('Watch "Atlas" updated');
    const job = store.findByName("Atlas");
    expect(job?.debounceSec).toBe(300);
    expect(store.targets(job?.id ?? "").map((t) => t.chatJid)).toContain(VINI_2);
  });

  it("Given a watch, when the owner cancels the edit card (interpreted), then nothing changes", async () => {
    const { svc, store } = await created();
    await svc.proposeEdit({ name: "Atlas", removeTargets: ["Elaine"] }, null, false);
    expect(svc.answerProposal("cancel")).toBeNull();
    const card = svc.pendingCard();
    expect(card).toMatchObject({ kind: "watch_edit", optionsPerTarget: [] });
    expect(svc.answerCard(card?.id ?? "", { kind: "cancel" }).text).toContain("Nothing changed");
    expect(store.targets(store.findByName("Atlas")?.id ?? "")).toHaveLength(3);
  });

  it("Given the terminal, when the owner edits directly, then it applies at once and lists the changes", async () => {
    const { svc, store } = await created();
    const view = svc.edit("Atlas", {
      removeTargets: ["Elaine"],
      groupModes: [{ label: "Internal group Acme", groupMode: "all" }],
      window: "always",
    });
    expect(view.changes).toEqual([
      expect.stringContaining("remove Elaine"),
      "group Internal group Acme: every message (was mentions only)",
      "hours: any time (was Mon to Fri, 08:00 to 20:00)",
    ]);
    expect(store.findByName("Atlas")?.activeWindow).toBeNull();
    expect(() => svc.edit("Atlas", {})).toThrow(/nothing to change/);
    expect(() => svc.edit("Atlas", { removeTargets: ["Nobody"] })).toThrow(/no chat labeled/);
  });

  it("Given the owner's plain words in his chat, when he writes 'pause the Atlas watch' or 'which watches?', then the daemon does not act (it goes to the model); '/watch pause Atlas' still works", async () => {
    const { svc, store } = await created();
    expect(matchWatchChat("Pause the Atlas watch", svc)).toBeNull();
    expect(matchWatchChat("which watches?", svc)).toBeNull();
    expect(matchWatchChat("delete the Atlas watch.", svc)).toBeNull();
    expect(store.findByName("Atlas")?.state).toBe("active");
    expect(await matchWatchChat("/watch pause Atlas", svc)?.()).toBe('Paused the watch "Atlas".');
    expect(await matchWatchChat("/watches", svc)?.()).toContain("Atlas (paused)");
    expect(await matchWatchChat("/watch resume atlas", svc)?.()).toBe('Resumed the watch "Atlas".');
  });
});

describe("structural card answer", () => {
  const one = (jid: string) => ({ chatJid: jid, kind: "person" as const, display: "x" });
  const single = {
    targets: [
      { label: "a", query: "a", candidates: [one(VINI)] },
      { label: "b", query: "b", candidates: [one(ELAINE)] },
    ],
  };
  const multi = {
    targets: [
      { label: "a", query: "a", candidates: [one(VINI), one(VINI_2)] },
      { label: "b", query: "b", candidates: [one(ELAINE), one(GROUP)] },
    ],
  };

  it("Given words such as 'yes', 'cancel' or 'go ahead', when parsed, then they are not an answer (they go to the model)", () => {
    for (const word of ["yes", "cancel", "go ahead", "Yes!", "ok"]) {
      expect(parseProposalAnswer(word, single)).toEqual({ kind: "none" });
      expect(parseProposalAnswer(word, multi)).toEqual({ kind: "none" });
    }
  });

  it("Given every target with one candidate, when the owner answers '1', then it confirms all", () => {
    expect(parseProposalAnswer("1", single)).toEqual({ kind: "confirm", picks: [1, 1] });
    expect(parseProposalAnswer(" 1. ", single)).toEqual({ kind: "confirm", picks: [1, 1] });
  });

  it("Given several candidates, when the owner answers '1, 2' or '2;1', then those are the picks; '1' alone is the wrong count", () => {
    expect(parseProposalAnswer("1, 2", multi)).toEqual({ kind: "confirm", picks: [1, 2] });
    expect(parseProposalAnswer("2;1", multi)).toEqual({ kind: "confirm", picks: [2, 1] });
    expect(parseProposalAnswer("1", multi)).toMatchObject({ kind: "invalid" });
  });

  it("Given the word 'and' between the numbers, when parsed, then it is not a structural answer", () => {
    expect(parseProposalAnswer("1 and 2", multi)).toEqual({ kind: "none" });
  });
});

describe("card interpreter hook: answerCard", () => {
  it("Given an open creation card, when the brief is read, then it carries only id, kind, options per target and expiry", async () => {
    const { svc } = service();
    await svc.propose(ATLAS, null, false);
    expect(svc.pendingCard()).toEqual({
      id: expect.stringMatching(/^wpr/),
      kind: "watch_create",
      optionsPerTarget: [2, 1, 1],
      expiresAt: new Date(2026, 10, 24, 10, 0).getTime() + 30 * 60_000,
    });
  });

  it("Given an open card, when the interpreted answer confirms valid picks, then the watch is created through the same path and the card closes", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    const id = svc.pendingCard()?.id ?? "";
    const out = svc.answerCard(id, { kind: "confirm", picks: [2, 1, 1] });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('Watch "Atlas" is active');
    expect(store.targets(store.findByName("Atlas")?.id ?? "").map((t) => t.chatJid)).toContain(VINI_2);
    expect(svc.pendingCard()).toBeNull();
    expect(svc.answerCard(id, { kind: "confirm", picks: [1, 1, 1] })).toEqual({
      ok: false,
      text: "That watch card is no longer open.",
    });
  });

  it("Given an open card, when the interpreted answer has invalid picks, then nothing is saved, the card stays open and the text explains the choice", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    const id = svc.pendingCard()?.id ?? "";
    expect(svc.answerCard(id, { kind: "confirm", picks: [1, 3, 1] })).toEqual({
      ok: false,
      text: "I did not understand the choice: option 3 does not exist for B. Answer again with the numbers.",
    });
    expect(svc.answerCard(id, { kind: "confirm", picks: [1] }).text).toContain("expected 3 picks");
    expect(store.listJobs()).toHaveLength(0);
    expect(svc.pendingCard()?.id).toBe(id);
  });

  it("Given a wrong id or an expired card, when answered, then it is refused as no longer open", async () => {
    const { svc, store, advance } = service();
    await svc.propose(ATLAS, null, false);
    const id = svc.pendingCard()?.id ?? "";
    expect(svc.answerCard("wpr_other", { kind: "cancel" })).toEqual({
      ok: false,
      text: "That watch card is no longer open.",
    });
    advance(31 * 60_000);
    expect(svc.answerCard(id, { kind: "confirm", picks: [1, 1, 1] }).ok).toBe(false);
    expect(store.listJobs()).toHaveLength(0);
  });

  it("Given an edit card with no new targets, when the interpreted answer confirms with no picks, then the edit is applied", async () => {
    const { svc, store } = service();
    await svc.propose(ATLAS, null, false);
    svc.answerProposal("1, 1, 1");
    await svc.proposeEdit({ name: "Atlas", debounceMin: 5 }, null, false);
    const card = svc.pendingCard();
    expect(card).toMatchObject({ kind: "watch_edit", optionsPerTarget: [] });
    expect(svc.answerCard(card?.id ?? "", { kind: "confirm", picks: [] })).toMatchObject({ ok: true });
    expect(store.findByName("Atlas")?.debounceSec).toBe(300);
  });
});
