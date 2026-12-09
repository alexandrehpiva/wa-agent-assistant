/**
 * Group-send confirmation review: the owner's "yes" really covers THIS group and THIS content.
 * Frozen media (private copy, sha256 of the bytes, the media in the owner's chat before the card); group with a
 * differentiator and a namesake warning; people shown by their whole number and the source of the name; forwards
 * with source, author and the media shown; mentions and quotes. Real `WaService` with the real `GroupSendCards`.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupSendCards } from "../../src/agent/group-send/group-send-cards.js";
import type { SelfChatSendEntry } from "../../src/core/agent-ports.js";
import type { PolicyConfig } from "../../src/core/types.js";
import { GROUP_MEDIA_DIRNAME, snapshotMedia } from "../../src/service/group-media-snapshot.js";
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
const TWIN_GROUP_JID = "120363000000000777@g.us";
const OWNER_AFTER_CARD = { messageId: "OWNER1", timestamp: 1_700_000_001_000 };

let h: Harness;
let cards: GroupSendCards;
let ledger: SelfChatSendEntry[];

function setup(policy: Partial<PolicyConfig> = {}): void {
  h = createHarness({
    policy: { mode: "send", allowedRecipients: [ALLOWED_JID, GROUP_JID], allowGroups: true, ...policy },
  });
  h.driver.emit({
    type: "chats_upsert",
    chats: [
      { jid: GROUP_JID, kind: "group", name: "Acme & Globex" },
      { jid: ALLOWED_JID, kind: "user", name: "Alice" },
    ] as never,
  });
  ledger = [];
  h.service.registerSelfChatSend((entry) => ledger.push(entry));
  cards = new GroupSendCards({
    sender: h.service,
    clock: new FakeClock(),
    runAttended: () => true,
    runTainted: () => false,
    lastSelfOutputBefore: () => h.store.queryMessages({ chatJid: SELF_JID, limit: 1 })[0]?.id ?? null,
  });
  h.service.setGroupSendConfirmer(cards);
}

afterEach(() => h?.cleanup());

function ownerTexts(): string[] {
  return h.driver
    .callsTo("sendText")
    .filter((c) => c.args[0] === SELF_JID)
    .map((c) => String(c.args[1]));
}

async function cardShown(): Promise<string> {
  await vi.waitFor(() => {
    expect(cards.count()).toBe(1);
    expect(ownerTexts().some((t) => t.includes("1 yes, 2 no, or write the adjustment"))).toBe(true);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return ownerTexts().at(-1) ?? "";
}

async function answer(digit: "1" | "2"): Promise<void> {
  const action = cards.matchDigit(digit, 0, OWNER_AFTER_CARD);
  if (!action) throw new Error("no group card matched");
  await action();
}

function group(jid: string, subject: string, participants: number) {
  return {
    jid,
    subject,
    description: null,
    ownerJid: null,
    createdAt: null,
    announce: false,
    restrict: false,
    participants: Array.from({ length: participants }, (_, i) => ({
      jid: `55119000000${String(i).padStart(2, "0")}@s.whatsapp.net`,
      role: "member" as const,
    })),
  };
}

describe("the media the owner approves is the media that goes", () => {
  it("Given a photo to a group, when the card opens, then the photo goes to the owner's chat first (ledger as notice), from a private 0600 copy in a 0700 folder", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "jpeg-original");

    const pending = h.service.sendMedia({ chat: GROUP_JID, kind: "image", path: file });
    pending.catch(() => undefined);
    await cardShown();

    const previews = h.driver.callsTo("sendMedia").filter((c) => c.args[0] === SELF_JID);
    expect(previews).toHaveLength(1);
    const previewPath = (previews[0]?.args[1] as { path: string } | undefined)?.path ?? "";
    const dir = join(h.stateDir, GROUP_MEDIA_DIRNAME);
    expect(previewPath.startsWith(`${dir}/`)).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(previewPath).mode & 0o777).toBe(0o600);
    const previewId = (previews[0]?.args[2] as { messageId: string } | undefined)?.messageId;
    expect(ledger).toContainEqual({ messageId: previewId, chatJid: SELF_JID, purpose: "notice" });
    // The preview comes before the card in the owner's chat.
    const order = h.driver.calls.filter((c) => c.args[0] === SELF_JID).map((c) => c.method);
    expect(order).toEqual(["sendMedia", "sendText"]);
    cards.cancelAll();
    await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("Given the card shows the sha256 of the bytes and the real file name, when the caller declares another name, then both appear and the declared one is marked as the caller's", async () => {
    setup();
    const file = join(h.outboxDir, "real-report.pdf");
    writeFileSync(file, "pdf-bytes");
    const sha = createHash("sha256").update("pdf-bytes").digest("hex");

    const pending = h.service.sendMedia({
      chat: GROUP_JID,
      kind: "document",
      path: file,
      fileName: "vacation-plan.pdf",
    });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain('Document, file "real-report.pdf"');
    expect(card).toContain(
      'Name that will appear in the group (chosen by the requester): "vacation-plan.pdf"',
    );
    expect(card).toContain(`File check (sha256): ${sha.slice(0, 16)}`);
    expect(card).toContain("The exact media is in the message right above this card.");
    cards.cancelAll();
  });

  it("Given the original file is swapped while the card waits, when the owner says 1, then the group gets the approved bytes from the copy, and the copy is removed", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "approved-bytes");
    const sentBytes: string[] = [];
    const original = h.driver.sendMedia.bind(h.driver);
    h.driver.sendMedia = async (jid, media, opts) => {
      if (jid === GROUP_JID) sentBytes.push(readFileSync(media.path, "utf8"));
      return original(jid, media, opts);
    };

    const pending = h.service.sendMedia({ chat: GROUP_JID, kind: "image", path: file });
    await cardShown();
    writeFileSync(file, "swapped-after-the-card");
    await answer("1");

    await expect(pending).resolves.toMatchObject({ outcome: "sent", chatJid: GROUP_JID });
    expect(sentBytes).toEqual(["approved-bytes"]);
    const groupCall = h.driver.callsTo("sendMedia").find((c) => c.args[0] === GROUP_JID);
    const sentPath = (groupCall?.args[1] as { path: string } | undefined)?.path ?? "";
    expect(sentPath.startsWith(join(h.stateDir, GROUP_MEDIA_DIRNAME))).toBe(true);
    expect(existsSync(sentPath)).toBe(false);
  });

  it("Given the owner says 2, when the send ends, then the private copy is removed and nothing goes to the group", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "x");

    const pending = h.service.sendMedia({ chat: GROUP_JID, kind: "image", path: file });
    pending.catch(() => undefined);
    await cardShown();
    await answer("2");

    await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_declined" } });
    expect(readdirSync(join(h.stateDir, GROUP_MEDIA_DIRNAME))).toEqual([]);
    expect(h.driver.callsTo("sendMedia").filter((c) => c.args[0] === GROUP_JID)).toHaveLength(0);
  });

  it("Given a media send to an individual chat, when sending, then no copy and no preview are made (unchanged path)", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "x");

    await h.service.sendMedia({ chat: ALLOWED_JID, kind: "image", path: file });

    expect(existsSync(join(h.stateDir, GROUP_MEDIA_DIRNAME))).toBe(false);
    expect(h.driver.callsTo("sendMedia").map((c) => c.args[0])).toEqual([ALLOWED_JID]);
  });

  it("Given the source became a symlink, when copying, then the snapshot refuses it (no link is followed)", async () => {
    setup();
    const target = join(h.outboxDir, "real.jpg");
    const link = join(h.outboxDir, "link.jpg");
    writeFileSync(target, "x");
    symlinkSync(target, link);

    await expect(
      snapshotMedia(link, { dir: join(h.stateDir, GROUP_MEDIA_DIRNAME), maxBytes: 1000 }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("Given a preview path outside the private folder, when asked to show it, then the service refuses", async () => {
    setup();
    const file = join(h.outboxDir, "photo.jpg");
    writeFileSync(file, "x");

    await expect(
      h.service.sendSelfGroupPreview({
        preview: { type: "file", path: file, kind: "image", mimetype: null, fileName: "photo.jpg" },
        messageId: "3EB0AAAAAAAAAAAAAAAA",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
  });
});

describe("the card tells same-named groups apart", () => {
  it("Given two known groups with the same normalized name, when sending to one, then the card shows participants, the id tail and a same-name warning", async () => {
    setup();
    h.store.upsertGroups([group(GROUP_JID, "Acme & Globex", 12), group(TWIN_GROUP_JID, "ACME & globex ", 3)]);

    const pending = h.service.sendText({ chat: GROUP_JID, text: "Good morning" });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain(
      'I will send this to the group "Acme & Globex" (12 participants, id ending in 000001):',
    );
    expect(card).toContain("Warning: another group or chat with this same name exists.");
    cards.cancelAll();
  });

  it("Given a unique group name, when sending, then there is no same-name warning", async () => {
    setup();
    h.store.upsertGroups([group(GROUP_JID, "Acme & Globex", 2)]);

    const pending = h.service.sendText({ chat: GROUP_JID, text: "Good morning" });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain("(2 participants, id ending in 000001)");
    expect(card).not.toContain("same name");
    cards.cancelAll();
  });
});

describe("people are shown by their full number, with where the name comes from", () => {
  it("Given a participant known only by the name they gave themselves, when adding, then the number comes first, whole, and the name is marked as self-declared", async () => {
    setup({ allowedRecipients: [ALLOWED_JID, OTHER_JID, GROUP_JID] });
    h.store.upsertGroups([group(GROUP_JID, "Acme & Globex", 1)]);
    h.store.upsertContacts([
      {
        jid: OTHER_JID,
        phone: "5511999990002",
        name: null,
        pushName: "Bank Manager ".repeat(10),
        isBusiness: false,
      },
    ]);

    const pending = h.service.updateGroupParticipants({
      chat: GROUP_JID,
      participants: [OTHER_JID],
      action: "add",
    });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain('Add: +5511999990002 (name the person chose: "Bank Manager');
    cards.cancelAll();
  });

  it("Given a text that mentions people and replies to a message, when the card opens, then it lists each number and an excerpt of the quoted message", async () => {
    setup();
    h.store.upsertContacts([
      { jid: ALLOWED_JID, phone: "5511999990001", name: "Alice", pushName: null, isBusiness: false },
    ]);
    const quotedMessage = incoming(GROUP_JID, "Anyone reviewing PR 42 today?", { senderJid: OTHER_JID });
    h.driver.emit({ type: "messages_upsert", messages: [quotedMessage], history: false });

    const pending = h.service.sendText({
      chat: GROUP_JID,
      text: "I will review it",
      mentions: [ALLOWED_JID, OTHER_JID],
      replyToMessageId: quotedMessage.id,
    });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain('Mentioning: +5511999990001 (name saved by you: "Alice"), +5511999990002');
    expect(card).toContain('In reply to the message from +5511999990002: "Anyone reviewing PR 42 today?"');
    cards.cancelAll();
  });
});

describe("a forward shows where it comes from and the media itself", () => {
  it("Given a photo forwarded from a person's chat to a group, when the card opens, then it names the source chat and author and the owner gets the same message forwarded first", async () => {
    setup();
    h.store.upsertContacts([
      { jid: ALLOWED_JID, phone: "5511999990001", name: "Alice", pushName: null, isBusiness: false },
    ]);
    const photo = incoming(ALLOWED_JID, "photo caption", {
      kind: "image",
      media: {
        mimetype: "image/jpeg",
        fileName: null,
        sizeBytes: 10,
        durationSeconds: null,
        localPath: null,
      },
    });
    h.driver.emit({ type: "messages_upsert", messages: [photo], history: false });

    const pending = h.service.forwardMessage({ chat: ALLOWED_JID, messageId: photo.id, toChat: GROUP_JID });
    pending.catch(() => undefined);
    const card = await cardShown();

    expect(card).toContain('Source: the chat with +5511999990001 (name saved by you: "Alice")');
    expect(card).toContain('written by +5511999990001 (name saved by you: "Alice")');
    expect(card).toContain("The exact media is in the message right above this card.");
    const forwards = h.driver.callsTo("forward");
    expect(forwards.map((c) => c.args[0])).toEqual([SELF_JID]);
    expect((forwards[0]?.args[1] as { id: string } | undefined)?.id).toBe(photo.id);
    cards.cancelAll();
    await expect(pending).rejects.toMatchObject({ details: { reason: "group_send_cancelled" } });
    expect(h.driver.callsTo("forward").filter((c) => c.args[0] === GROUP_JID)).toHaveLength(0);
  });
});
