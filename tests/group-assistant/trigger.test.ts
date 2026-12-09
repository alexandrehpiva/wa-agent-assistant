import { describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import { GROUP_LIMITS, GROUP_REPLY_PREFIX } from "../../src/group-assistant/constants.js";
import { decideGroupMessage } from "../../src/group-assistant/trigger.js";
import { GROUP, groupConfig, MEMBER, OTHER_GROUP, OWNER, STRANGER } from "./helpers.js";

const NOW = 1_800_000_000_000;

function message(over: Partial<Message> = {}): Message {
  return {
    id: "MSG1",
    chatJid: GROUP,
    senderJid: MEMBER,
    senderName: "Bob",
    fromMe: false,
    timestamp: NOW - 1000,
    kind: "text",
    text: "Does this apartment have parking?",
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq: 1,
    ...over,
  };
}

const ledger = new Set<string>();
const deps = {
  ledgerHas: (chat: string, id: string) => ledger.has(`${chat}|${id}`),
  replyPrefix: GROUP_REPLY_PREFIX,
  now: NOW,
};
const decide = (m: Message, group = groupConfig()) => decideGroupMessage(m, group, deps);

describe("decideGroupMessage", () => {
  it("given a message from an allowed member, when deciding, then it triggers and is not from the owner", () => {
    expect(decide(message())).toEqual({ trigger: true, fromOwner: false });
  });

  it("given the owner typing on the phone (same account as the bot, fromMe), when deciding, then it triggers", () => {
    const m = message({ fromMe: true, senderJid: OWNER, text: "tell me more about the one downtown" });
    expect(decide(m)).toEqual({ trigger: true, fromOwner: true });
  });

  it("given a fromMe message that the daemon sent (ledger), when deciding, then it is an echo even without the prefix", () => {
    ledger.add(`${GROUP}|BOT1`);
    const m = message({ id: "BOT1", fromMe: true, senderJid: OWNER, text: "text without signature" });
    expect(decide(m)).toEqual({ trigger: false, reason: "own_reply" });
    ledger.clear();
  });

  it("given a fromMe message starting with the robot signature (the 8h routine), when deciding, then it never triggers", () => {
    const m = message({ fromMe: true, senderJid: OWNER, text: "  🤖 Search of 12/05: nothing new" });
    expect(decide(m)).toEqual({ trigger: false, reason: "signature_prefix" });
  });

  it("given a member whose message starts with the signature, when deciding, then it is ignored as well", () => {
    expect(decide(message({ text: "🤖 hi" }))).toEqual({ trigger: false, reason: "signature_prefix" });
  });

  it("given a sender that is not in the list, when deciding, then it is ignored", () => {
    expect(decide(message({ senderJid: STRANGER }))).toEqual({
      trigger: false,
      reason: "sender_not_allowed",
    });
  });

  it("given a sender with no JID, when deciding, then it is ignored", () => {
    expect(decide(message({ senderJid: null }))).toEqual({ trigger: false, reason: "sender_not_allowed" });
  });

  it("given the member listed as a LID, when the message arrives with the LID and a device suffix, then it triggers", () => {
    const group = groupConfig({ allowedSenders: ["88001122334455@lid"] });
    expect(decide(message({ senderJid: "88001122334455:7@lid" }), group)).toMatchObject({ trigger: true });
  });

  it("given a forwarded message, when deciding, then it never triggers", () => {
    expect(decide(message({ forwarded: true }))).toEqual({ trigger: false, reason: "forwarded" });
    expect(decide(message({ forwarded: true, fromMe: true, senderJid: OWNER }))).toEqual({
      trigger: false,
      reason: "forwarded",
    });
  });

  it("given an old message, when deciding, then it is stale", () => {
    const old = message({ timestamp: NOW - GROUP_LIMITS.maxRequestAgeMs - 1 });
    expect(decide(old)).toEqual({ trigger: false, reason: "stale" });
    expect(decide(message({ timestamp: NOW + 120_000 }))).toEqual({ trigger: false, reason: "stale" });
  });

  it("given another chat, a disabled group, a non-text kind, an empty text or an edited message, when deciding, then none triggers", () => {
    expect(decide(message({ chatJid: OTHER_GROUP }))).toEqual({ trigger: false, reason: "not_group" });
    expect(decide(message(), groupConfig({ enabled: false }))).toEqual({
      trigger: false,
      reason: "group_disabled",
    });
    expect(decide(message({ kind: "image" }))).toEqual({ trigger: false, reason: "unsupported_kind" });
    expect(decide(message({ text: "   " }))).toEqual({ trigger: false, reason: "empty" });
    expect(decide(message({ edited: true }))).toEqual({ trigger: false, reason: "edited_or_deleted" });
    expect(decide(message({ deleted: true }))).toEqual({ trigger: false, reason: "edited_or_deleted" });
  });

  it("given the group JID in another case, when deciding, then it still matches", () => {
    expect(decide(message({ chatJid: GROUP.toUpperCase() }))).toMatchObject({ trigger: true });
  });
});
