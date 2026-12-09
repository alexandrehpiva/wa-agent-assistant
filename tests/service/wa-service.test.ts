import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PolicyMode } from "../../src/core/types.js";
import { WaError } from "../../src/core/types.js";
import type { WaService } from "../../src/service/wa-service.js";
import {
  ALLOWED_JID,
  ALLOWED_PHONE,
  createHarness,
  GROUP_JID,
  type Harness,
  incoming,
  OTHER_JID,
} from "../helpers/harness.js";

let h: Harness;
let ownMessageId: string;
let incomingId: string;

const SECRET_TEXT = "super secret body 4242";

function seed(harness: Harness): void {
  const mine = incoming(ALLOWED_JID, "mine", { fromMe: true });
  const theirs = incoming(ALLOWED_JID, "hello there");
  ownMessageId = mine.id;
  incomingId = theirs.id;
  harness.driver.emit({
    type: "chats_upsert",
    chats: [{ jid: ALLOWED_JID, kind: "user", name: "Alice" }] as never,
  });
  harness.driver.emit({ type: "messages_upsert", messages: [mine, theirs], history: false });
  harness.store.upsertGroups([
    {
      jid: GROUP_JID,
      subject: "Team",
      description: null,
      ownerJid: null,
      createdAt: null,
      announce: false,
      restrict: false,
      participants: [],
    },
  ]);
  harness.driver.emit({
    type: "chats_upsert",
    chats: [{ jid: GROUP_JID, kind: "group", name: "Team" }] as never,
  });
}

function build(mode: PolicyMode, extra: Parameters<typeof createHarness>[0] = {}): Harness {
  const harness = createHarness({
    ...extra,
    policy: {
      mode,
      allowedRecipients: [ALLOWED_JID, GROUP_JID],
      allowGroups: true,
      // These tests cover the plain model (group on the allowlist, no card); group confirmation has its own tests.
      groupSendConfirmation: "off",
      ...extra.policy,
    },
  });
  seed(harness);
  return harness;
}

afterEach(() => h?.cleanup());

type Action = {
  name: string;
  minMode: PolicyMode;
  run: (s: WaService) => Promise<unknown>;
  driverMethod: string;
};

const actions: Action[] = [
  {
    name: "markRead",
    minMode: "interact",
    run: (s) => s.markRead({ chat: ALLOWED_JID }),
    driverMethod: "markRead",
  },
  {
    name: "react",
    minMode: "interact",
    run: (s) => s.react({ chat: ALLOWED_JID, messageId: incomingId, emoji: "👍" }),
    driverMethod: "react",
  },
  {
    name: "star",
    minMode: "interact",
    run: (s) => s.star({ chat: ALLOWED_JID, messageId: incomingId, starred: true }),
    driverMethod: "star",
  },
  {
    name: "pinChat",
    minMode: "interact",
    run: (s) => s.pinChat({ chat: ALLOWED_JID, pinned: true }),
    driverMethod: "pinChat",
  },
  {
    name: "muteChat",
    minMode: "interact",
    run: (s) => s.muteChat({ chat: ALLOWED_JID, durationMs: 1000 }),
    driverMethod: "muteChat",
  },
  {
    name: "archiveChat",
    minMode: "interact",
    run: (s) => s.archiveChat({ chat: ALLOWED_JID, archived: true }),
    driverMethod: "archiveChat",
  },
  {
    name: "setTyping",
    minMode: "interact",
    run: (s) => s.setTyping({ chat: ALLOWED_JID, state: "composing" }),
    driverMethod: "setTyping",
  },
  {
    name: "sendText",
    minMode: "send",
    run: (s) => s.sendText({ chat: ALLOWED_JID, text: "hi" }),
    driverMethod: "sendText",
  },
  {
    name: "sendLocation",
    minMode: "send",
    run: (s) => s.sendLocation({ chat: ALLOWED_JID, latitude: 1, longitude: 2 }),
    driverMethod: "sendLocation",
  },
  {
    name: "sendContact",
    minMode: "send",
    run: (s) =>
      s.sendContact({ chat: ALLOWED_JID, contacts: [{ displayName: "Bob", phone: "+55 11 98888-7777" }] }),
    driverMethod: "sendContacts",
  },
  {
    name: "sendPoll",
    minMode: "send",
    run: (s) => s.sendPoll({ chat: ALLOWED_JID, question: "q?", options: ["a", "b"] }),
    driverMethod: "sendPoll",
  },
  {
    name: "forwardMessage",
    minMode: "send",
    run: (s) => s.forwardMessage({ chat: ALLOWED_JID, messageId: incomingId, toChat: ALLOWED_JID }),
    driverMethod: "forward",
  },
  {
    name: "editMessage",
    minMode: "send",
    run: (s) => s.editMessage({ chat: ALLOWED_JID, messageId: ownMessageId, text: "edited" }),
    driverMethod: "edit",
  },
  {
    name: "deleteMessage",
    minMode: "send",
    run: (s) => s.deleteMessage({ chat: ALLOWED_JID, messageId: ownMessageId, forEveryone: true }),
    driverMethod: "deleteMessage",
  },
  {
    name: "createDraft",
    minMode: "draft",
    run: (s) => s.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "hi" } }),
    driverMethod: "",
  },
  {
    name: "createGroup",
    minMode: "send",
    run: (s) => s.createGroup({ subject: "G", participants: [ALLOWED_PHONE] }),
    driverMethod: "groupCreate",
  },
  {
    name: "updateGroupParticipants",
    minMode: "send",
    run: (s) => s.updateGroupParticipants({ chat: GROUP_JID, participants: [ALLOWED_PHONE], action: "add" }),
    driverMethod: "groupParticipants",
  },
  {
    name: "updateGroup",
    minMode: "send",
    run: (s) => s.updateGroup({ chat: GROUP_JID, subject: "New" }),
    driverMethod: "groupUpdate",
  },
  {
    name: "leaveGroup",
    minMode: "send",
    run: (s) => s.leaveGroup({ chat: GROUP_JID }),
    driverMethod: "groupLeave",
  },
  {
    name: "getGroupInviteLink",
    minMode: "send",
    run: (s) => s.getGroupInviteLink({ chat: GROUP_JID }),
    driverMethod: "groupInviteCode",
  },
];

const modes: PolicyMode[] = ["readonly", "interact", "draft", "send"];
const rank = (m: PolicyMode) => modes.indexOf(m);

describe("policy matrix through WaService", () => {
  for (const mode of modes) {
    for (const action of actions) {
      const allowed = rank(mode) >= rank(action.minMode);
      it(`given mode ${mode}, when calling ${action.name}, then it is ${allowed ? "allowed" : "denied with POLICY_DENIED"}`, async () => {
        h = build(mode);
        const result = action.run(h.service);
        if (allowed) {
          await expect(result).resolves.toBeDefined();
          if (action.driverMethod) expect(h.driver.callsTo(action.driverMethod).length).toBe(1);
        } else {
          await expect(result).rejects.toMatchObject({ code: "POLICY_DENIED" });
          if (action.driverMethod) expect(h.driver.callsTo(action.driverMethod).length).toBe(0);
          expect(h.store.listAudit(5).some((a) => a.outcome === "denied")).toBe(true);
        }
      });
    }
  }

  for (const mode of modes) {
    it(`given mode ${mode}, when reading chats, messages and status, then reads always work`, async () => {
      h = build(mode);
      expect((await h.service.listChats()).items.length).toBeGreaterThan(0);
      expect((await h.service.listMessages({ chat: ALLOWED_JID })).items.length).toBe(2);
      expect((await h.service.status()).mode).toBe(mode);
      expect((await h.service.getPolicy()).mode).toBe(mode);
    });
  }

  it("given draft mode, when sending media directly, then it is denied with a hint about drafts", async () => {
    h = build("draft");
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "x" })).rejects.toThrow(/draft/i);
  });
});

describe("allowlist, groups, dry run and rate limit", () => {
  it("given a recipient outside the allowlist, when sending, then POLICY_DENIED and nothing is sent", async () => {
    h = build("send");
    await expect(h.service.sendText({ chat: OTHER_JID, text: "x" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("given an empty allowlist, when sending, then it fails closed", async () => {
    h = build("send", { policy: { allowedRecipients: [] } });
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "x" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  });

  it("given allowGroups false, when sending to an allowlisted group, then it is denied", async () => {
    h = build("send", { policy: { allowGroups: false } });
    await expect(h.service.sendText({ chat: GROUP_JID, text: "x" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  });

  it("given an allowlisted group and allowGroups, when sending, then it is sent", async () => {
    h = build("send");
    await expect(h.service.sendText({ chat: GROUP_JID, text: "x" })).resolves.toMatchObject({
      outcome: "sent",
    });
  });

  it("given dryRun, when sending, then outcome dry_run, no driver call and an audit row dry_run", async () => {
    h = build("send", { policy: { dryRun: true } });
    const result = await h.service.sendText({ chat: ALLOWED_JID, text: "x" });
    expect(result).toMatchObject({ outcome: "dry_run", messageId: null });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.listAudit(1)[0]?.outcome).toBe("dry_run");
  });

  it("given perMinute 1, when sending twice, then the second is RATE_LIMITED with retry info", async () => {
    h = build("send", {
      policy: {
        rateLimits: {
          perMinute: 1,
          perHour: 60,
          perDay: 300,
          perChatPerMinute: 3,
          interactionsPerMinute: 30,
          jitterMinMs: 0,
          jitterMaxMs: 0,
        },
      },
    });
    await h.service.sendText({ chat: ALLOWED_JID, text: "one" });
    const error = await h.service.sendText({ chat: ALLOWED_JID, text: "two" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WaError);
    expect((error as WaError).code).toBe("RATE_LIMITED");
    expect((error as WaError).details).toHaveProperty("retryAfterMs");
    expect(h.driver.callsTo("sendText")).toHaveLength(1);
  });

  it("given a driver failure, when sending, then DRIVER_ERROR and an audit row error", async () => {
    h = build("send");
    h.driver.failWith = new Error("boom");
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "x" })).rejects.toMatchObject({
      code: "DRIVER_ERROR",
    });
    expect(h.store.listAudit(1)[0]?.outcome).toBe("error");
  });

  it("given a disconnected socket, when sending, then NOT_CONNECTED", async () => {
    h = build("send", { connected: false });
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "x" })).rejects.toMatchObject({
      code: "NOT_CONNECTED",
    });
  });

  it("given a logged out session, when sending, then LOGGED_OUT", async () => {
    h = build("send");
    h.driver.setState("logged_out");
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "x" })).rejects.toMatchObject({
      code: "LOGGED_OUT",
    });
  });

  it("given successful and denied writes with secret text, when listing the audit, then no entry contains the text", async () => {
    h = build("send");
    await h.service.sendText({ chat: ALLOWED_JID, text: SECRET_TEXT });
    await h.service.sendText({ chat: OTHER_JID, text: SECRET_TEXT }).catch(() => undefined);
    await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: SECRET_TEXT } });
    await h.service.editMessage({ chat: ALLOWED_JID, messageId: ownMessageId, text: SECRET_TEXT });
    await h.service.sendPoll({ chat: ALLOWED_JID, question: SECRET_TEXT, options: ["a", "b"] });
    await h.service
      .sendMedia({
        chat: ALLOWED_JID,
        kind: "image",
        path: join(h.outboxDir, "none.png"),
        caption: SECRET_TEXT,
      })
      .catch(() => undefined);
    const audit = await h.service.listAudit({ limit: 100 });
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audit)).not.toContain("secret body");
  });

  it("given a sent text, when reading the chat, then the sent message is stored as fromMe", async () => {
    h = build("send");
    const result = await h.service.sendText({ chat: ALLOWED_JID, text: "stored" });
    const stored = h.store.getMessage(ALLOWED_JID, result.messageId ?? "");
    expect(stored).toMatchObject({ fromMe: true, text: "stored" });
  });
});

describe("chat resolution", () => {
  it("given a phone with formatting, when getting the chat, then it resolves to the JID", async () => {
    h = build("readonly");
    const chat = await h.service.getChat("+55 (11) 99999-0001");
    expect(chat.jid).toBe(ALLOWED_JID);
    expect(h.driver.callsTo("onWhatsApp")).toHaveLength(0);
  });

  it("given a unique name, when resolving, then it finds the chat", async () => {
    h = build("readonly");
    expect((await h.service.getChat("alice")).jid).toBe(ALLOWED_JID);
  });

  it("given a JID with device suffix, when resolving, then the device is stripped", async () => {
    h = build("readonly");
    expect((await h.service.getChat(`${ALLOWED_PHONE}:12@s.whatsapp.net`)).jid).toBe(ALLOWED_JID);
  });

  it("given an unknown phone that WhatsApp knows, when resolving, then the Brazil variant is found through onWhatsApp", async () => {
    h = build("readonly");
    h.driver.accounts.set("551187654321", "551187654321@s.whatsapp.net");
    const contact = await h.service.getContact("+55 11 98765-4321");
    expect(contact.jid).toBe("551187654321@s.whatsapp.net");
    expect(h.driver.callsTo("onWhatsApp")[0]?.args[0]).toEqual(["5511987654321", "551187654321"]);
  });

  it("given an unknown phone without account, when resolving, then NOT_FOUND", async () => {
    h = build("readonly");
    await expect(h.service.getContact("+55 11 90000-1111")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("given an unknown name, when resolving, then NOT_FOUND", async () => {
    h = build("readonly");
    await expect(h.service.getChat("nobody here")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("given a name matching 7 chats, when resolving, then AMBIGUOUS_CHAT lists at most 5 candidates", async () => {
    h = build("readonly");
    for (let i = 0; i < 7; i++) {
      h.store.upsertChats([{ jid: `55119111100${i}@s.whatsapp.net`, kind: "user", name: `Carlos ${i}` }]);
    }
    const error = (await h.service.getChat("carlos").catch((e: unknown) => e)) as WaError;
    expect(error.code).toBe("AMBIGUOUS_CHAT");
    expect((error.details?.candidates as unknown[] | undefined)?.length).toBe(5);
  });

  it("given a contact known only by pushName and no chat, when resolving by name, then its JID is returned", async () => {
    h = build("readonly");
    h.store.upsertContacts([
      { jid: OTHER_JID, phone: "5511999990002", name: null, pushName: "Pete Junior", isBusiness: false },
    ]);
    expect((await h.service.getChat("pete")).jid).toBe(OTHER_JID);
    expect((await h.service.getChat("PETE JUNIOR")).jid).toBe(OTHER_JID);
  });

  it("given two matches and one accent-insensitive exact name, when resolving, then the exact one wins", async () => {
    h = build("readonly");
    h.store.upsertChats([
      { jid: "5511911110001@s.whatsapp.net", name: "José" },
      { jid: "5511911110002@s.whatsapp.net", name: "José Carlos" },
    ]);
    expect((await h.service.getChat("jose")).jid).toBe("5511911110001@s.whatsapp.net");
  });

  it("given an exact pushName match among several candidates, when resolving, then it is not ambiguous", async () => {
    h = build("readonly");
    h.store.upsertChats([{ jid: ALLOWED_JID, name: "Pete Sr" }]);
    h.store.upsertContacts([
      { jid: OTHER_JID, phone: null, name: null, pushName: "Pete", isBusiness: false },
    ]);
    expect((await h.service.getChat("Pete")).jid).toBe(OTHER_JID);
  });

  it("given a non-group chat, when asking for group info, then INVALID_INPUT", async () => {
    h = build("readonly");
    await expect(h.service.getGroupInfo(ALLOWED_JID)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("sender names feed contacts", () => {
  it("given incoming messages with senderName, when persisted, then pushName is recorded on the sender contact", () => {
    h = build("readonly");
    const m = { ...incoming(GROUP_JID, "hi"), senderJid: OTHER_JID, senderName: "Beto" };
    h.driver.emit({ type: "messages_upsert", messages: [m], history: false });
    expect(h.store.getContact(OTHER_JID)?.pushName).toBe("Beto");
  });

  it("given own messages or a null senderName, when persisted, then no contact is created", () => {
    h = build("readonly");
    const own = {
      ...incoming(ALLOWED_JID, "mine", { fromMe: true }),
      senderJid: ALLOWED_JID,
      senderName: "Eu",
    };
    const anon = { ...incoming(GROUP_JID, "anon"), senderJid: OTHER_JID, senderName: null };
    h.driver.emit({ type: "messages_upsert", messages: [own, anon], history: true });
    expect(h.store.getContact(ALLOWED_JID)).toBeNull();
    expect(h.store.getContact(OTHER_JID)).toBeNull();
  });
});

describe("drafts", () => {
  it("given draft mode, when creating a draft, then it is pending, previews the text and expires in 15 minutes", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: "Alice", text: "see you" } });
    expect(draft.status).toBe("pending");
    expect(draft.chatJid).toBe(ALLOWED_JID);
    expect(draft.preview).toContain("see you");
    expect(draft.expiresAt - draft.createdAt).toBe(15 * 60 * 1000);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("given a pending draft, when confirming, then it is sent once and cannot be confirmed again", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "ok" } });
    const sent = await h.service.confirmDraft({ draftId: draft.id });
    expect(sent.outcome).toBe("sent");
    expect(h.driver.callsTo("sendText")).toHaveLength(1);
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(1);
  });

  it("given a draft past its expiry, when confirming, then it fails and nothing is sent", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "late" } });
    h.now.value += 16 * 60 * 1000;
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("given a draft and a policy that no longer allows the recipient, when confirming, then POLICY_DENIED", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    h.config.allowedRecipients.length = 0;
    const strict = build("draft", { policy: { allowedRecipients: [OTHER_JID] } });
    strict.store.saveDraft(draft);
    await expect(strict.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(strict.driver.callsTo("sendText")).toHaveLength(0);
    strict.cleanup();
  });

  it("given a draft to a recipient outside the allowlist, when creating it, then POLICY_DENIED", async () => {
    h = build("draft");
    await expect(
      h.service.createDraft({ type: "text", input: { chat: OTHER_JID, text: "x" } }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  });

  it("given a discarded draft, when listing, then it is gone and confirming fails", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    await h.service.discardDraft({ draftId: draft.id });
    expect(await h.service.listDrafts()).toHaveLength(0);
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("given a failing send, when confirming, then the draft stays pending", async () => {
    h = build("draft");
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    h.driver.failWith = new Error("down");
    await expect(h.service.confirmDraft({ draftId: draft.id })).rejects.toMatchObject({
      code: "DRIVER_ERROR",
    });
    expect((await h.service.listDrafts())[0]?.id).toBe(draft.id);
  });

  it("given dryRun, when confirming, then nothing is sent and the draft stays pending", async () => {
    h = build("draft", { policy: { dryRun: true } });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "x" } });
    expect(await h.service.confirmDraft({ draftId: draft.id })).toMatchObject({ outcome: "dry_run" });
    expect(await h.service.listDrafts()).toHaveLength(1);
  });

  it("given an unknown draft id, when confirming, then NOT_FOUND", async () => {
    h = build("draft");
    await expect(h.service.confirmDraft({ draftId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("new messages and long-poll", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("given no sinceSeq, when getting new messages, then only the cursor is returned", async () => {
    h = build("readonly");
    const result = await h.service.getNewMessages();
    expect(result.items).toEqual([]);
    expect(result.cursor).toBe(h.store.latestSeq());
  });

  it("given history batches, when polling from an earlier cursor, then history is skipped but the cursor advances", async () => {
    h = build("readonly");
    const cursor = h.store.latestSeq();
    h.driver.emit({
      type: "messages_upsert",
      messages: [incoming(ALLOWED_JID, "old 1"), incoming(ALLOWED_JID, "old 2")],
      history: true,
    });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "live")], history: false });
    const result = await h.service.getNewMessages({ sinceSeq: cursor });
    expect(result.items.map((m) => m.text)).toEqual(["live"]);
    expect(result.cursor).toBe(h.store.latestSeq());
  });

  it("given a waiter, when a new message arrives, then it wakes up with the message", async () => {
    h = build("readonly");
    const pending = h.service.waitForMessages({ timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(1000);
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "ping")], history: false });
    const result = await pending;
    expect(result.items.map((m) => m.text)).toEqual(["ping"]);
  });

  it("given a waiter, when only history arrives, then it keeps waiting until the timeout", async () => {
    h = build("readonly");
    const pending = h.service.waitForMessages({ timeoutMs: 5000 });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "old")], history: true });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.cursor).toBe(h.store.latestSeq());
  });

  it("given no traffic, when the timeout elapses, then it returns empty at the current cursor", async () => {
    h = build("readonly");
    const pending = h.service.waitForMessages({ timeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ items: [], cursor: h.store.latestSeq() });
  });

  it("given a timeout above the maximum, when waiting, then it is clamped to 55 seconds", async () => {
    h = build("readonly");
    let done = false;
    const pending = h.service.waitForMessages({ timeoutMs: 999_999 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(54_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await pending;
    expect(done).toBe(true);
  });

  it("given an abort signal, when it fires, then the waiter returns early", async () => {
    h = build("readonly");
    const controller = new AbortController();
    const pending = h.service.waitForMessages({ timeoutMs: 50_000 }, { signal: controller.signal });
    controller.abort();
    expect((await pending).items).toEqual([]);
  });

  it("given a chat filter, when a message arrives in another chat, then the waiter does not wake with it", async () => {
    h = build("readonly");
    const pending = h.service.waitForMessages({ chat: ALLOWED_JID, timeoutMs: 3000 });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(OTHER_JID, "elsewhere")], history: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).items).toEqual([]);
  });

  it("given own messages, when polling, then they are excluded unless includeFromMe", async () => {
    h = build("readonly");
    const cursor = h.store.latestSeq();
    h.driver.emit({
      type: "messages_upsert",
      messages: [incoming(ALLOWED_JID, "mine", { fromMe: true })],
      history: false,
    });
    expect((await h.service.getNewMessages({ sinceSeq: cursor })).items).toHaveLength(0);
    expect((await h.service.getNewMessages({ sinceSeq: cursor, includeFromMe: true })).items).toHaveLength(1);
  });
});

describe("media path validation", () => {
  it("given a file inside the media root, when sending, then the real path reaches the driver", async () => {
    h = build("send");
    const file = join(h.outboxDir, "pic.png");
    writeFileSync(file, "png-bytes");
    await h.service.sendMedia({ chat: ALLOWED_JID, kind: "image", path: file });
    const media = h.driver.callsTo("sendMedia")[0]?.args[1] as { path: string; mimetype: string };
    expect(media.path).toBe(file);
    expect(media.mimetype).toBe("image/png");
  });

  it("given a path with .. escaping the root, when sending, then it is rejected", async () => {
    h = build("send");
    writeFileSync(join(h.stateDir, "secret.txt"), "x");
    await expect(
      h.service.sendMedia({
        chat: ALLOWED_JID,
        kind: "document",
        path: join(h.outboxDir, "..", "secret.txt"),
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });

  it("given a symlink inside the root pointing outside, when sending, then it is rejected", async () => {
    h = build("send");
    writeFileSync(join(h.stateDir, "secret.txt"), "x");
    symlinkSync(join(h.stateDir, "secret.txt"), join(h.outboxDir, "link.txt"));
    await expect(
      h.service.sendMedia({ chat: ALLOWED_JID, kind: "document", path: join(h.outboxDir, "link.txt") }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("given a symlinked directory pointing outside, when sending a file through it, then it is rejected", async () => {
    h = build("send");
    mkdirSync(join(h.stateDir, "outside"));
    writeFileSync(join(h.stateDir, "outside", "a.txt"), "x");
    symlinkSync(join(h.stateDir, "outside"), join(h.outboxDir, "dir"));
    await expect(
      h.service.sendMedia({ chat: ALLOWED_JID, kind: "document", path: join(h.outboxDir, "dir", "a.txt") }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("given a file above maxMediaBytes, when sending, then it is rejected naming the limit", async () => {
    h = build("send", { policy: { maxMediaBytes: 4 } });
    const file = join(h.outboxDir, "big.bin");
    writeFileSync(file, "123456789");
    await expect(h.service.sendMedia({ chat: ALLOWED_JID, kind: "document", path: file })).rejects.toThrow(
      /maxMediaBytes/,
    );
  });

  it("given a relative path, a URL and a directory, when sending, then each is rejected", async () => {
    h = build("send");
    for (const path of ["pic.png", "https://example.com/a.png", h.outboxDir]) {
      await expect(h.service.sendMedia({ chat: ALLOWED_JID, kind: "image", path })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  });

  it("given a missing and an outside file, when sending, then the errors are identical (no existence oracle)", async () => {
    h = build("send");
    writeFileSync(join(h.stateDir, "exists.txt"), "x");
    const a = (await h.service
      .sendMedia({ chat: ALLOWED_JID, kind: "document", path: join(h.stateDir, "exists.txt") })
      .catch((e: unknown) => e)) as WaError;
    const b = (await h.service
      .sendMedia({ chat: ALLOWED_JID, kind: "document", path: join(h.stateDir, "missing.txt") })
      .catch((e: unknown) => e)) as WaError;
    expect(a.message).toBe(b.message);
  });
});

describe("input validation and domain rules", () => {
  it("given an empty text, when sending, then INVALID_INPUT", async () => {
    h = build("send");
    await expect(h.service.sendText({ chat: ALLOWED_JID, text: "   " })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("given duplicate poll options, when sending a poll, then INVALID_INPUT", async () => {
    h = build("send");
    await expect(
      h.service.sendPoll({ chat: ALLOWED_JID, question: "q", options: ["a", "A"] }),
    ).rejects.toThrow(/unique/);
  });

  it("given a message not sent by me, when editing, then INVALID_INPUT", async () => {
    h = build("send");
    await expect(
      h.service.editMessage({ chat: ALLOWED_JID, messageId: incomingId, text: "x" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("given an unknown message id, when reacting, then NOT_FOUND", async () => {
    h = build("interact");
    await expect(
      h.service.react({ chat: ALLOWED_JID, messageId: "nope", emoji: "👍" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("given a reply to an unknown message, when sending, then NOT_FOUND", async () => {
    h = build("send");
    await expect(
      h.service.sendText({ chat: ALLOWED_JID, text: "x", replyToMessageId: "nope" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("given a markRead in dry run, then nothing reaches the driver", async () => {
    h = build("interact", { policy: { dryRun: true } });
    await h.service.markRead({ chat: ALLOWED_JID });
    expect(h.driver.callsTo("markRead")).toHaveLength(0);
  });
});

describe("login and connection state", () => {
  it("given a stopped driver that emits a QR, when logging in, then it returns ASCII and a 0600 PNG", async () => {
    h = createHarness({ connected: false });
    h.driver.onStart = [{ type: "qr", qr: "2@abcdefghijk,lmnop,qrstuv==" }];
    const result = await h.service.login();
    expect(result.state).toBe("awaiting_login");
    expect(result.qr).toContain("2@");
    expect(result.qrAscii?.length).toBeGreaterThan(50);
    const { statSync } = await import("node:fs");
    expect(statSync(result.qrPngPath ?? "").mode & 0o777).toBe(0o600);
    expect((await h.service.status()).loginPending).toBe(true);
  });

  it("given a pending login, when WhatsApp rotates the QR, then the PNG on disk is refreshed", async () => {
    const { readFileSync } = await import("node:fs");
    h = createHarness({ connected: false });
    h.driver.onStart = [{ type: "qr", qr: "2@first,qr,one==" }];
    const result = await h.service.login();
    const pngPath = result.qrPngPath ?? "";
    const first = readFileSync(pngPath);
    h.driver.emit({ type: "qr", qr: "2@second,qr,two==" });
    await vi.waitFor(() => expect(readFileSync(pngPath).equals(first)).toBe(false));
    expect(readFileSync(pngPath.replace(/\.png$/, ".html"), "utf8")).toContain('http-equiv="refresh"');
  });

  it("given a phone, when logging in, then a pairing code is returned", async () => {
    h = createHarness({ connected: false });
    h.driver.onStart = [{ type: "qr", qr: "2@x,y,z" }];
    const result = await h.service.login({ phone: "+55 11 99999-0001" });
    expect(result.pairingCode).toBe("ABCD1234");
    expect(h.driver.callsTo("requestPairingCode")[0]?.args[0]).toBe("5511999990001");
  });

  it("given an already connected session, when logging in, then it says so without starting the driver", async () => {
    h = createHarness();
    const result = await h.service.login();
    expect(result.state).toBe("connected");
    expect(h.driver.callsTo("start")).toHaveLength(0);
  });

  it("given a connection event, when asking status, then account phone, name and latestSeq are reported without device suffix", async () => {
    h = createHarness();
    const status = await h.service.status();
    expect(status).toMatchObject({
      state: "connected",
      accountPhone: "5511900000000",
      accountName: "Me",
      mode: "send",
    });
  });

  it("given logout, then the driver logs out and the state becomes logged_out", async () => {
    h = createHarness();
    await h.service.logout();
    expect(h.driver.callsTo("logout")).toHaveLength(1);
    expect((await h.service.status()).state).toBe("logged_out");
  });
});

describe("reads and media download", () => {
  it("given messages, when paging with limit 1, then a cursor is returned and drives the next page", async () => {
    h = build("readonly");
    const first = await h.service.listMessages({ chat: ALLOWED_JID, limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await h.service.listMessages({
      chat: ALLOWED_JID,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  });

  it("given a message with media, when downloading twice, then the driver is called once and the path is cached", async () => {
    h = build("readonly");
    const file = join(h.stateDir, "media-file.jpg");
    writeFileSync(file, "x");
    h.driver.downloadResult = { path: file, mimetype: "image/jpeg", sizeBytes: 1 };
    const m = incoming(ALLOWED_JID, "pic", {
      kind: "image",
      media: { mimetype: "image/jpeg", fileName: null, sizeBytes: 1, durationSeconds: null, localPath: null },
    });
    h.driver.emit({ type: "messages_upsert", messages: [m], history: false });
    expect((await h.service.downloadMedia({ chat: ALLOWED_JID, messageId: m.id })).path).toBe(file);
    expect((await h.service.downloadMedia({ chat: ALLOWED_JID, messageId: m.id })).path).toBe(file);
    expect(h.driver.callsTo("downloadMedia")).toHaveLength(1);
  });

  it("given a text message, when downloading media, then INVALID_INPUT", async () => {
    h = build("readonly");
    await expect(h.service.downloadMedia({ chat: ALLOWED_JID, messageId: incomingId })).rejects.toMatchObject(
      { code: "INVALID_INPUT" },
    );
  });

  it("given driver events, when they arrive, then they are persisted (update, reaction, read_state)", async () => {
    h = build("readonly");
    h.driver.emit({
      type: "message_update",
      chatJid: ALLOWED_JID,
      id: incomingId,
      patch: { edited: true, text: "changed" },
    });
    h.driver.emit({
      type: "reaction",
      chatJid: ALLOWED_JID,
      id: incomingId,
      senderJid: OTHER_JID,
      emoji: "🔥",
    });
    h.driver.emit({ type: "read_state", chatJid: ALLOWED_JID, unreadCount: 7 });
    expect(h.store.getMessage(ALLOWED_JID, incomingId)).toMatchObject({
      edited: true,
      text: "changed",
      reactions: { "🔥": 1 },
    });
    expect(h.store.getChat(ALLOWED_JID)?.unreadCount).toBe(7);
  });
});

describe("driver-driven edge cases", () => {
  it("given a logged out session, when logging in, then the driver wipes the session and starts again", async () => {
    h = createHarness();
    h.driver.onStart = [{ type: "qr", qr: "2@x,y,z" }];
    h.driver.setState("logged_out");
    await h.service.login();
    expect(h.driver.calls.map((c) => c.method)).toEqual(["logout", "start"]);
  });

  it("given a stopped state with a reason, when asking status, then lastDisconnectReason is surfaced and login restarts", async () => {
    h = createHarness();
    h.driver.emit({ type: "connection", state: "stopped", reason: "connection replaced" });
    expect((await h.service.status()).lastDisconnectReason).toBe("connection replaced");
    h.driver.onStart = [{ type: "qr", qr: "2@x,y,z" }];
    await h.service.login();
    expect(h.driver.callsTo("start")).toHaveLength(1);
  });

  it("given a voice note that is not OGG, when sending, then INVALID_INPUT explains how to convert", async () => {
    h = build("send");
    const file = join(h.outboxDir, "note.mp3");
    writeFileSync(file, "x");
    await expect(h.service.sendMedia({ chat: ALLOWED_JID, kind: "voice", path: file })).rejects.toThrow(
      /OGG\/Opus/,
    );
    const ogg = join(h.outboxDir, "note.ogg");
    writeFileSync(ogg, "x");
    await expect(h.service.sendMedia({ chat: ALLOWED_JID, kind: "voice", path: ogg })).resolves.toMatchObject(
      { outcome: "sent" },
    );
  });

  it("given a contact keyed by lid with a phone, when resolving by phone, then the lid chat is found", async () => {
    h = build("readonly");
    h.store.upsertContacts([
      { jid: "999111@lid", phone: "5511977776666", name: "Lidia", pushName: null, isBusiness: false },
    ]);
    const contact = await h.service.getContact("+55 11 97777-6666");
    expect(contact.jid).toBe("999111@lid");
    expect(h.driver.callsTo("onWhatsApp")).toHaveLength(0);
  });

  it("given an allowlisted phone and a lid contact mapped to it, when sending to the lid, then the alias is accepted", async () => {
    h = build("send");
    h.store.upsertContacts([
      { jid: "999222@lid", phone: ALLOWED_PHONE, name: "Alice lid", pushName: null, isBusiness: false },
    ]);
    await expect(h.service.sendText({ chat: "999222@lid", text: "hi" })).resolves.toMatchObject({
      outcome: "sent",
    });
  });

  it("given the driver reports media gone after restart, when downloading, then the error explains it", async () => {
    h = build("readonly");
    h.driver.failWith = new WaError("NOT_FOUND", "raw message not cached");
    const m = incoming(ALLOWED_JID, "pic", {
      kind: "image",
      media: { mimetype: "image/jpeg", fileName: null, sizeBytes: 1, durationSeconds: null, localPath: null },
    });
    h.driver.emit({ type: "messages_upsert", messages: [m], history: false });
    await expect(h.service.downloadMedia({ chat: ALLOWED_JID, messageId: m.id })).rejects.toThrow(
      /no longer downloadable/,
    );
  });
});
