/**
 * Conditional group release. With `allowGroups` on and `groupSendConfirmation: "always"`, every send to a group, by
 * any actor, waits for the owner's yes on a card with the group and the exact content. The tests use the real
 * `WaService` (real policy, fake driver) with the real `GroupSendCards` wired to it; the card goes to the own chat
 * through the service itself, as in production.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupSendCards } from "../../src/agent/group-send/group-send-cards.js";
import type { PolicyConfig } from "../../src/core/types.js";
import { WaError } from "../../src/core/types.js";
import { runWithActor } from "../../src/service/actor-context.js";
import { FakeClock } from "../helpers/fake-clock.js";
import {
  ALLOWED_JID,
  createHarness,
  GROUP_JID,
  type Harness,
  incoming,
  OTHER_JID,
} from "../helpers/harness.js";

const SELF_JID = "5511900000000@s.whatsapp.net";
const OTHER_GROUP_JID = "120363000000000002@g.us";
const TEXT = "Thanks, Bob! Thanks for the help with the deploy.";

let h: Harness;
let cards: GroupSendCards;
let clock: FakeClock;
const attended = new Set<string>();

function setup(policy: Partial<PolicyConfig> = {}, bind = true): void {
  h = createHarness({
    // The group is on the allowlist; with confirmation on, the owner's card decides each send.
    policy: { mode: "send", allowedRecipients: [ALLOWED_JID, GROUP_JID], allowGroups: true, ...policy },
  });
  h.driver.emit({
    type: "chats_upsert",
    chats: [
      { jid: GROUP_JID, kind: "group", name: "Acme & Globex" },
      { jid: OTHER_GROUP_JID, kind: "group", name: "Family" },
      { jid: ALLOWED_JID, kind: "user", name: "Alice" },
    ] as never,
  });
  clock = new FakeClock();
  attended.clear();
  cards = new GroupSendCards({
    sender: h.service,
    clock,
    runAttended: (runId) => attended.has(runId),
    runTainted: () => false,
    // No outbound ledger in the harness: the last message in the own chat is the daemon's last output.
    lastSelfOutputBefore: () => h.store.queryMessages({ chatJid: SELF_JID, limit: 1 })[0]?.id ?? null,
  });
  if (bind) h.service.setGroupSendConfirmer(cards);
}

afterEach(() => h?.cleanup());

/** Real sends to the group (the card goes to the own chat and does not count). */
function sentTo(jid: string): unknown[][] {
  return h.driver
    .callsTo("sendText")
    .filter((c) => c.args[0] === jid)
    .map((c) => c.args);
}

/** Texts that reached the owner's own chat (cards and notices). */
function ownerTexts(): string[] {
  return sentTo(SELF_JID).map((args) => String(args[1]));
}

async function cardShown(count = 1): Promise<void> {
  await vi.waitFor(() => {
    expect(cards.count()).toBe(count);
    expect(
      ownerTexts().filter((t) => t.includes("1 yes, 2 no, or write the adjustment")).length,
    ).toBeGreaterThan(0);
  });
}

/** The owner's message arrives after the card (the fake driver stamps every send at the same instant). */
const OWNER_AFTER_CARD = { messageId: "OWNER1", timestamp: 1_700_000_001_000 };

async function answerDigit(digit: "1" | "2"): Promise<string> {
  // The card's instant is recorded when its send returns.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const action = cards.matchDigit(digit, 0, OWNER_AFTER_CARD);
  if (!action) throw new Error("no group card matched the digit");
  return action();
}

describe("groups stay closed without allowGroups", () => {
  it("Given allowGroups false, when sending to a group, then POLICY_DENIED groups_disabled, no card and nothing sent", async () => {
    setup({ allowGroups: false });

    await expect(h.service.sendText({ chat: GROUP_JID, text: TEXT })).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "groups_disabled" },
    });
    expect(cards.count()).toBe(0);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given allowGroups true but no confirmation card bound (assistant off), when sending to a group, then it is denied", async () => {
    setup({}, false);

    await expect(h.service.sendText({ chat: GROUP_JID, text: TEXT })).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "group_send_confirmation_unavailable" },
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given groupSendConfirmation off, when sending to a group outside the allowlist, then the old rule denies it", async () => {
    setup({ groupSendConfirmation: "off", allowedRecipients: [ALLOWED_JID] });

    await expect(h.service.sendText({ chat: GROUP_JID, text: TEXT })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(cards.count()).toBe(0);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });
});

describe("the card and the owner's answer", () => {
  it("Given a send to a group, when the card is shown, then it names the group, has the exact text and the three answers, and nothing is sent yet", async () => {
    setup();

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    pending.catch(() => undefined);
    await cardShown();

    const card = ownerTexts().at(-1) ?? "";
    expect(card).toContain(
      'I will send this to the group "Acme & Globex" (unknown participants, id ending in ',
    );
    expect(card).toContain(`"${TEXT}"`);
    expect(card).toContain("Can I send it? 1 yes, 2 no, or write the adjustment.");
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    cards.cancelAll();
    await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
  });

  it("Given no answer, when the card expires, then nothing is sent and the owner is told", async () => {
    setup();

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    pending.catch(() => undefined);
    await cardShown();
    clock.advance(15 * 60_000);

    await expect(pending).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "group_send_unanswered" },
    });
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    await vi.waitFor(() =>
      expect(ownerTexts().at(-1)).toContain("expired without an answer. I sent nothing."),
    );
  });

  it("Given the card, when the owner answers 1, then exactly that text goes to that group once", async () => {
    setup();

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    await cardShown();
    const ack = await answerDigit("1");

    await expect(pending).resolves.toMatchObject({ outcome: "sent", chatJid: GROUP_JID });
    expect(ack).toBe(
      'Done, it is going to the group "Acme & Globex" (unknown participants, id ending in 000001) now, exactly as I showed it.',
    );
    expect(sentTo(GROUP_JID)).toEqual([[GROUP_JID, TEXT, expect.anything()]]);
    expect(cards.count()).toBe(0);
  });

  it("Given the card, when the owner answers 2, then nothing is sent and the caller is told not to retry", async () => {
    setup();

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    pending.catch(() => undefined);
    await cardShown();
    const ack = await answerDigit("2");

    await expect(pending).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "group_send_declined" },
    });
    expect(ack).toBe(
      'All right, I sent nothing to the group "Acme & Globex" (unknown participants, id ending in 000001).',
    );
    expect(sentTo(GROUP_JID)).toHaveLength(0);
  });

  it("Given the card, when the owner asks for an adjustment, then nothing is sent, his words go back to the caller and the new text needs a NEW card", async () => {
    setup();

    const first = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    first.catch(() => undefined);
    await cardShown();
    const [open] = cards.briefs();
    const ack = cards.answer(open?.id ?? "", {
      kind: "adjust",
      instruction: "drop the deploy and say thanks",
    });

    const error = await first.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WaError);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "group_send_adjust", ownerAdjustment: "drop the deploy and say thanks" },
    });
    expect(ack).toContain("The new text comes back for you to confirm");
    expect(sentTo(GROUP_JID)).toHaveLength(0);

    // The adjusted text does not go out by itself: it opens another card, with the new text.
    const cardsBefore = ownerTexts().length;
    const second = h.service.sendText({ chat: GROUP_JID, text: "Thanks, Bob!" });
    await vi.waitFor(() => expect(ownerTexts().length).toBeGreaterThan(cardsBefore + 0));
    await cardShown();
    expect(ownerTexts().at(-1)).toContain('"Thanks, Bob!"');
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    await answerDigit("1");
    await expect(second).resolves.toMatchObject({ outcome: "sent" });
    expect(sentTo(GROUP_JID)).toEqual([[GROUP_JID, "Thanks, Bob!", expect.anything()]]);
  });
});

describe("the owner takes a request to the assistant to adjust it", () => {
  it("Given the card, when it is cancelled for adjusting, then the requester gets the fixed instruction from the daemon, nothing is sent and a new request opens a new card", async () => {
    setup();

    const first = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    first.catch(() => undefined);
    await cardShown();
    const [open] = cards.briefs();
    expect(cards.cancelForAdjust(open?.id ?? "")).toBe(true);

    const error = await first.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WaError);
    expect(error).toMatchObject({ code: "POLICY_DENIED", details: { reason: "group_send_owner_adjusting" } });
    expect((error as WaError).message).toContain("Do not send the original again");
    expect((error as WaError).message).toContain("do not act on your own");
    expect(sentTo(GROUP_JID)).toHaveLength(0);

    const second = h.service.sendText({ chat: GROUP_JID, text: "Thanks, Bob!" });
    await cardShown();
    expect(ownerTexts().at(-1)).toContain('"Thanks, Bob!"');
    await answerDigit("1");
    await expect(second).resolves.toMatchObject({ outcome: "sent" });
    expect(sentTo(GROUP_JID)).toEqual([[GROUP_JID, "Thanks, Bob!", expect.anything()]]);
  });
});

describe("an approval is single use, for that group and that content", () => {
  it("Given a text was approved and sent, when the same text is sent again, then a new card is required", async () => {
    setup();

    const first = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    await cardShown();
    await answerDigit("1");
    await first;

    const second = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    second.catch(() => undefined);
    await cardShown();
    expect(sentTo(GROUP_JID)).toHaveLength(1);
    cards.cancelAll();
    await expect(second).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
    expect(sentTo(GROUP_JID)).toHaveLength(1);
  });

  it("Given two group sends waiting, when the owner answers a bare 1, then nothing is decided and he is asked to quote", async () => {
    setup({ allowedRecipients: [ALLOWED_JID, GROUP_JID, OTHER_GROUP_JID] });

    const a = h.service.sendText({ chat: GROUP_JID, text: "Text A" });
    const b = h.service.sendText({ chat: OTHER_GROUP_JID, text: "Text B" });
    a.catch(() => undefined);
    b.catch(() => undefined);
    await cardShown(2);

    const reply = await answerDigit("1");
    expect(reply).toContain("Answer by quoting the request message");
    expect(cards.count()).toBe(2);
    expect(h.driver.callsTo("sendText").filter((c) => c.args[0] !== SELF_JID)).toHaveLength(0);

    // Quoting group B's card, only B goes out, with text B.
    const cardB = cards.briefs()[1];
    const quoted = cards.matchQuoted("1", cardB?.messageId ?? "");
    await quoted?.();
    await expect(b).resolves.toMatchObject({ outcome: "sent", chatJid: OTHER_GROUP_JID });
    expect(sentTo(OTHER_GROUP_JID)).toEqual([[OTHER_GROUP_JID, "Text B", expect.anything()]]);
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    cards.cancelAll();
    await expect(a).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
  });

  it("Given a group card is open with another daemon card, when the owner answers a bare 1, then nothing is decided", async () => {
    setup();

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    pending.catch(() => undefined);
    await cardShown();

    const reply = await cards.matchDigit("1", 1, OWNER_AFTER_CARD)?.();
    expect(reply).toContain("There are 2 requests waiting");
    expect(cards.count()).toBe(1);
    cards.cancelAll();
  });
});

describe("every actor needs the card, nothing dispenses it", () => {
  it.each(["mcp", "cli"] as const)(
    "Given the %s actor (Claude Code session over MCP, or the CLI an agent can run through Bash), when sending to a group, then the card is required",
    async (actor) => {
      setup();

      const pending = runWithActor(actor, () => h.service.sendText({ chat: GROUP_JID, text: TEXT }));
      await cardShown();
      expect(sentTo(GROUP_JID)).toHaveLength(0);
      expect(ownerTexts().at(-1)).toContain(
        actor === "mcp"
          ? "Requested by: a Claude Code session (MCP), as the client itself declared."
          : "Requested by: the terminal (wa command), as the client itself declared.",
      );
      await answerDigit("1");
      await expect(pending).resolves.toMatchObject({ outcome: "sent" });
    },
  );

  it("Given an assistant run the owner started, when it sends to a group, then the card is required (approval layers, bypass and pre-authorization do not reach the service)", async () => {
    setup();
    attended.add("run-owner");

    const pending = runWithActor(
      "assistant",
      () => h.service.sendText({ chat: GROUP_JID, text: TEXT }),
      "run-owner",
    );
    await cardShown();
    expect(cards.pendingForRun("run-owner")).toBe(true);
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    await answerDigit("1");
    await expect(pending).resolves.toMatchObject({ outcome: "sent" });
  });

  it("Given an assistant run nobody started (session notice, watch, routine), when it sends to a group, then it is refused with no card", async () => {
    setup();

    await expect(
      runWithActor("assistant", () => h.service.sendText({ chat: GROUP_JID, text: TEXT }), "run-wake"),
    ).rejects.toMatchObject({ code: "POLICY_DENIED", details: { reason: "group_send_unattended" } });
    expect(cards.count()).toBe(0);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given the caller disconnects while the card waits, then the card is cancelled, nothing is sent and the owner is told", async () => {
    setup();
    const controller = new AbortController();

    const pending = runWithActor(
      "mcp",
      () => h.service.sendText({ chat: GROUP_JID, text: TEXT }),
      null,
      controller.signal,
    );
    pending.catch(() => undefined);
    await cardShown();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    await vi.waitFor(() => expect(ownerTexts().at(-1)).toContain("was cancelled before your answer"));
  });

  it("Given a group that IS in the allowlist, when sending with the confirmation on, then the card is still required", async () => {
    setup({ allowedRecipients: [ALLOWED_JID, GROUP_JID] });

    const pending = h.service.sendText({ chat: GROUP_JID, text: TEXT });
    pending.catch(() => undefined);
    await cardShown();
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    cards.cancelAll();
  });
});

describe("every kind of group send goes through the card", () => {
  it("Given media, a poll, a location and a contact to a group, when sending, then each one waits for its own card", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "jpeg");

    const calls = [
      () => h.service.sendMedia({ chat: GROUP_JID, kind: "image", path: file, caption: "Look at this" }),
      () => h.service.sendPoll({ chat: GROUP_JID, question: "Lunch?", options: ["Yes", "No"] }),
      () => h.service.sendLocation({ chat: GROUP_JID, latitude: -23.5, longitude: -46.6, name: "Office" }),
      () =>
        h.service.sendContact({
          chat: GROUP_JID,
          contacts: [{ displayName: "Bia", phone: "5511988887777" }],
        }),
    ];
    const expected = ['Caption: "Look at this"', 'Poll: "Lunch?"', 'Name: "Office"', 'Contact: "Bia"'];
    for (const [i, call] of calls.entries()) {
      const pending = call();
      pending.catch(() => undefined);
      await cardShown();
      expect(ownerTexts().at(-1)).toContain(expected[i]);
      expect(h.driver.calls.filter((c) => c.args[0] === GROUP_JID)).toHaveLength(0);
      await answerDigit("2");
      await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_declined" } });
    }
  });

  it("Given a forward, a reaction, an edit and a delete-for-everyone in a group, when requested, then each one waits for the card", async () => {
    setup();
    const theirs = incoming(GROUP_JID, "Good morning, everyone");
    const mine = incoming(GROUP_JID, "Meeting at 10am", { fromMe: true });
    const elsewhere = incoming(ALLOWED_JID, "Here is the report link");
    h.driver.emit({ type: "messages_upsert", messages: [theirs, mine, elsewhere], history: false });

    const calls = [
      () => h.service.forwardMessage({ chat: ALLOWED_JID, messageId: elsewhere.id, toChat: GROUP_JID }),
      () => h.service.react({ chat: GROUP_JID, messageId: theirs.id, emoji: "👍" }),
      () => h.service.editMessage({ chat: GROUP_JID, messageId: mine.id, text: "Meeting at 11am" }),
      () => h.service.deleteMessage({ chat: GROUP_JID, messageId: mine.id, forEveryone: true }),
    ];
    const expected = [
      '"Here is the report link"',
      'React with 👍 on the message "Good morning, everyone"',
      'New text: "Meeting at 11am"',
      'Delete for everyone this message: "Meeting at 10am"',
    ];
    for (const [i, call] of calls.entries()) {
      const pending = call();
      pending.catch(() => undefined);
      await cardShown();
      expect(ownerTexts().at(-1)).toContain(expected[i]);
      await answerDigit("2");
      await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_declined" } });
    }
    for (const method of ["forward", "react", "edit", "deleteMessage"]) {
      expect(h.driver.callsTo(method)).toHaveLength(0);
    }
  });

  it("Given a draft to a group, when it is created then confirmed, then creating sends nothing and confirming waits for the card", async () => {
    setup();

    const draft = await h.service.createDraft({ type: "text", input: { chat: GROUP_JID, text: TEXT } });
    expect(cards.count()).toBe(0);
    const pending = h.service.confirmDraft({ draftId: draft.id });
    await cardShown();
    expect(sentTo(GROUP_JID)).toHaveLength(0);
    await answerDigit("1");
    await expect(pending).resolves.toMatchObject({ outcome: "sent" });
    expect(sentTo(GROUP_JID)).toEqual([[GROUP_JID, TEXT, expect.anything()]]);
  });

  it("Given group administration (subject, participants, leave, create), when requested, then each one waits for the card", async () => {
    setup({ allowedRecipients: [ALLOWED_JID, OTHER_JID, GROUP_JID] });
    h.store.upsertGroups([
      {
        jid: GROUP_JID,
        subject: "Acme & Globex",
        description: null,
        ownerJid: null,
        createdAt: null,
        announce: false,
        restrict: false,
        participants: [],
      },
    ]);

    const calls = [
      () => h.service.updateGroup({ chat: GROUP_JID, subject: "Acme, Globex and Initech" }),
      () => h.service.updateGroupParticipants({ chat: GROUP_JID, participants: [OTHER_JID], action: "add" }),
      () => h.service.leaveGroup({ chat: GROUP_JID }),
      () => h.service.createGroup({ subject: "New project", participants: [ALLOWED_JID] }),
    ];
    const expected = [
      'New group name: "Acme, Globex and Initech"',
      "Add: +5511999990002",
      'I will leave the group "Acme & Globex" (0 participants, id ending in ',
      'I will create a new group called "New project":',
    ];
    for (const [i, call] of calls.entries()) {
      const pending = call();
      pending.catch(() => undefined);
      await cardShown();
      expect(ownerTexts().at(-1)).toContain(expected[i]);
      expect(ownerTexts().at(-1)).toContain("Can I do it? 1 yes, 2 no, or write the adjustment.");
      await answerDigit("2");
      await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_declined" } });
    }
    for (const method of ["groupUpdate", "groupParticipants", "groupLeave", "groupCreate"]) {
      expect(h.driver.callsTo(method)).toHaveLength(0);
    }
  });

  it("Given a group text with characters the owner's chat changes (em dash, curly quotes), when sending, then it is refused before the card so the card is exact", async () => {
    setup();

    await expect(h.service.sendText({ chat: GROUP_JID, text: "Thanks — “great”" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "group_text_not_displayable" },
    });
    expect(cards.count()).toBe(0);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given dry run, when sending to a group, then no card is shown and nothing is sent", async () => {
    setup({ dryRun: true });

    await expect(h.service.sendText({ chat: GROUP_JID, text: TEXT })).resolves.toMatchObject({
      outcome: "dry_run",
    });
    expect(cards.count()).toBe(0);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });
});

describe("individual chats are unchanged", () => {
  it("Given an allowlisted person, when sending, then it goes at once with no card", async () => {
    setup();

    await expect(h.service.sendText({ chat: ALLOWED_JID, text: TEXT })).resolves.toMatchObject({
      outcome: "sent",
    });
    expect(cards.count()).toBe(0);
    expect(sentTo(ALLOWED_JID)).toHaveLength(1);
    expect(ownerTexts()).toHaveLength(0);
  });

  it("Given a person outside the allowlist, when sending, then it is still denied (the card is for groups only)", async () => {
    setup();

    await expect(h.service.sendText({ chat: OTHER_JID, text: TEXT })).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "not_allowlisted" },
    });
    expect(cards.count()).toBe(0);
  });

  it("Given typing presence in a group outside the allowlist, when requested, then the allowlist rule still applies (no card for presence)", async () => {
    setup({ mode: "send", allowedRecipients: [ALLOWED_JID] });

    await expect(h.service.setTyping({ chat: GROUP_JID, state: "composing" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(cards.count()).toBe(0);
  });
});

describe("a group the owner released without the card", () => {
  it("Given the group in the no-card list and in the allowlist, when sending, then it goes out at once with no card", async () => {
    setup({ groupsWithoutConfirmation: [GROUP_JID] });

    const result = await h.service.sendText({ chat: GROUP_JID, text: TEXT });

    expect(result).toMatchObject({ outcome: "sent", chatJid: GROUP_JID });
    expect(cards.count()).toBe(0);
  });

  it("Given another allowlisted group not in the no-card list, when sending, then the card is still required", async () => {
    setup({
      allowedRecipients: [ALLOWED_JID, GROUP_JID, OTHER_GROUP_JID],
      groupsWithoutConfirmation: [GROUP_JID],
    });

    const pending = h.service.sendText({ chat: OTHER_GROUP_JID, text: TEXT });
    pending.catch(() => undefined);

    await cardShown();
    expect(h.driver.callsTo("sendText").filter((c) => c.args[0] === OTHER_GROUP_JID)).toHaveLength(0);
  });

  it("Given a group in the no-card list but not in the allowlist, when sending, then it is denied", async () => {
    setup({ allowedRecipients: [ALLOWED_JID], groupsWithoutConfirmation: [GROUP_JID] });

    await expect(h.service.sendText({ chat: GROUP_JID, text: TEXT })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(cards.count()).toBe(0);
  });
});
