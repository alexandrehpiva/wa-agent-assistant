import { describe, expect, it } from "vitest";
import { buildCardPrompt, type CardBrief, parseCardVerdict } from "../../src/agent/cards/interpreter.js";
import { memberLabel, unnamedMemberLabel } from "../../src/group-assistant/context.js";
import { SCHEDULE_UNDO_TTL_MS, ScheduleUndoCards } from "../../src/group-assistant/undo-cards.js";
import { engineRig, GROUP, groupConfig, MEMBER, ROUTINE, STRANGER } from "./helpers.js";

const request = (times: string[]): string =>
  `Changed.\n<schedule_request>${JSON.stringify({ op: "set_times", routine: ROUTINE, times })}</schedule_request>`;

describe("owner notice of a schedule change made by the group", () => {
  it("given a liberated member asks to change the time, when the daemon applies it, then the owner is told before, after, who asked and how to undo, and the change stays applied", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.memberSays("change the search to 3 in the morning");
    await rig.settle();
    expect(rig.amesh.crons()).toEqual([`group-search-0300-${ROUTINE}|0 3 * * *|on`]);
    expect(rig.owner).toHaveLength(1);
    const notice = rig.owner[0] ?? "";
    expect(notice).toContain("Before: 08:00. Now: 03:00.");
    expect(notice).toContain("local time");
    expect(notice).toContain("Who asked in the group: Bob (Spouse).");
    expect(notice).toContain('reply to this notice with "undo"');
    expect(notice).not.toContain(MEMBER.split("@")[0] as string);
    expect(rig.undoCards.count()).toBe(1);
  });

  it("given a member the owner did not liberate wrote in the history, when a liberated member's burst changes the time, then the notice names that member by label, with no phone number", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.push({ senderJid: STRANGER, senderName: "Visitor", text: "change the search to 03:00" });
    rig.host.memberSays("is there a garage?");
    await rig.settle();
    const notice = rig.owner[0] ?? "";
    expect(notice).toContain("Who asked in the group: Bob (Spouse).");
    expect(notice).toContain("people you did not allow (Visitor)");
    expect(notice).not.toContain(STRANGER.split("@")[0] as string);
  });

  it("given a member whose display name is a phone number, when the notice is built, then it says 'unnamed member'", () => {
    expect(memberLabel("+55 11 95555-0000")).toBe(unnamedMemberLabel());
    expect(memberLabel(null)).toBe(unnamedMemberLabel());
    expect(memberLabel("Visitor")).toBe("Visitor");
  });

  it("given the owner answers the notice with undo, when the daemon restores, then the previous time is back and he is told", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.memberSays("change it to 03:00");
    await rig.settle();
    const id = rig.undoCards.briefs()[0]?.id as string;
    const reply = await rig.engine.undoSchedule(id);
    expect(reply).toContain("Undone");
    expect(reply).toContain("08:00");
    // The scheduler does not rename: the 08:00 slot comes back as an assistant copy (same command, stored template).
    expect(rig.amesh.crons()).toEqual([`group-search-0800-${ROUTINE}|0 8 * * *|on`]);
    expect(rig.undoCards.count()).toBe(0);
    expect(rig.audits.some((a) => a.action === "group_schedule_undo" && a.outcome === "ok")).toBe(true);
  });

  it("given a paused routine changed by the group, when the owner undoes it, then the previous slots come back with their on or off state", async () => {
    const rig = engineRig({
      reply: `<schedule_request>{"op":"pause","routine":"${ROUTINE}","times":[]}</schedule_request>`,
    });
    rig.host.memberSays("pause the search");
    await rig.settle();
    expect(rig.amesh.crons()).toEqual([`group-search-0800-${ROUTINE}|0 8 * * *|off`]);
    const id = rig.undoCards.briefs()[0]?.id as string;
    await rig.engine.undoSchedule(id);
    // The scheduler does not rename: the 08:00 slot comes back as an assistant copy (same command, stored template).
    expect(rig.amesh.crons()).toEqual([`group-search-0800-${ROUTINE}|0 8 * * *|on`]);
  });

  it("given the scheduler refuses the restore, when the owner undoes, then nothing changes and the card stays open to try again", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.memberSays("change it to 03:00");
    await rig.settle();
    const id = rig.undoCards.briefs()[0]?.id as string;
    rig.amesh.failOn = () => true;
    const reply = await rig.engine.undoSchedule(id);
    expect(reply).toContain("I could not undo");
    expect(rig.undoCards.count()).toBe(1);
  });

  it("given a card that already closed, when the owner undoes again, then the daemon says it is not open and changes nothing", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.memberSays("change it to 03:00");
    await rig.settle();
    const id = rig.undoCards.briefs()[0]?.id as string;
    await rig.engine.undoSchedule(id);
    expect(await rig.engine.undoSchedule(id)).toBe("That card is no longer open.");
  });

  it("given the group no longer lists the routine, when the owner undoes, then it is refused like any other change", async () => {
    const rig = engineRig({ reply: request(["03:00"]) });
    rig.host.memberSays("change it to 03:00");
    await rig.settle();
    rig.groups.value = [groupConfig({ schedules: [] })];
    const id = rig.undoCards.briefs()[0]?.id as string;
    const reply = await rig.engine.undoSchedule(id);
    expect(reply).toContain("I could not undo");
    expect(rig.amesh.crons()).toEqual([`group-search-0300-${ROUTINE}|0 3 * * *|on`]);
  });
});

describe("undo cards", () => {
  const entry = {
    groupJid: GROUP,
    routine: ROUTINE,
    previous: [{ time: "08:00", enabled: true }],
    before: "08:00",
    after: "03:00",
  };

  it("given one open card, when the owner sends the lone digit 1, then it targets that card; other digits and words do not", () => {
    let now = 1_000;
    const cards = new ScheduleUndoCards(() => now);
    const id = cards.open(entry);
    expect(cards.digitTarget("1")).toBe(id);
    expect(cards.digitTarget(" 1. ")).toBe(id);
    expect(cards.digitTarget("2")).toBeNull();
    expect(cards.digitTarget("undo")).toBeNull();
    now += 1;
    cards.open({ ...entry, routine: "other" });
    expect(cards.digitTarget("1")).toBeNull();
  });

  it("given a card older than the term, when listed, then it is gone", () => {
    let now = 1_000;
    const cards = new ScheduleUndoCards(() => now);
    cards.open(entry);
    now += SCHEDULE_UNDO_TTL_MS + 1;
    expect(cards.count()).toBe(0);
  });

  it("given the card interpreter prompt, when a schedule_undo card is open, then it names the routine and says a bare yes is not an answer", () => {
    const cards: CardBrief[] = [{ id: "undo-1", kind: "schedule_undo", label: ROUTINE }];
    const prompt = buildCardPrompt("undo", cards);
    expect(prompt).toContain(`Routine: ${ROUTINE}.`);
    expect(prompt).toContain("a bare yes or ok is NOT an answer");
  });

  it("given the model answers yes or no for the undo card, when parsed, then yes and no are accepted and picks or adjust are not", () => {
    const cards: CardBrief[] = [{ id: "undo-1", kind: "schedule_undo", label: ROUTINE }];
    expect(parseCardVerdict('{"card":"undo-1","choice":"yes"}', cards)).toMatchObject({
      kind: "answer",
      choice: { kind: "yes" },
    });
    expect(parseCardVerdict('{"card":"undo-1","choice":"no"}', cards)).toMatchObject({
      kind: "answer",
      choice: { kind: "no" },
    });
    expect(parseCardVerdict('{"card":"undo-1","choice":"picks","picks":[1]}', cards)).toEqual({
      kind: "none",
    });
    expect(parseCardVerdict('{"card":"undo-1","choice":"adjust"}', cards)).toEqual({ kind: "none" });
  });
});

describe("the schedule undo cards the panel mirror lists", () => {
  it("given an open card, when the mirror asks, then it gets the id and a deadline of the card's lifetime, and an expired card leaves", () => {
    let now = 1_000;
    const cards = new ScheduleUndoCards(() => now);
    const id = cards.open({ routine: ROUTINE, before: "08:00", after: "03:00" } as never);

    expect(cards.openRequests()).toEqual([{ id, expiresAt: 1_000 + SCHEDULE_UNDO_TTL_MS }]);

    now += SCHEDULE_UNDO_TTL_MS + 1;
    expect(cards.openRequests()).toEqual([]);
  });
});
