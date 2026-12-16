/**
 * `wa_delete_owner_message` and `wa_list_owner_messages`: the restricted way for the assistant to remove one message of
 * the owner from his own chat. The chat is fixed, only his own non-assistant messages qualify, and it goes on his side only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { OwnerMessageDeleter } from "../../../src/agent/owner-delete/deleter.js";
import { bindOwnerMessageDeleter, ownerDeleteModule } from "../../../src/agent/owner-delete/module.js";
import type { Message } from "../../../src/core/types.js";
import { createHarness, type Harness, incoming, OTHER_JID, OWN_JID } from "../../helpers/harness.js";

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
  bindOwnerMessageDeleter(null);
});

const apk = (id: string, name = "app-release.apk") =>
  incoming(OWN_JID, "", {
    id,
    fromMe: true,
    senderJid: OWN_JID,
    kind: "document",
    media: {
      mimetype: "application/vnd.android.package-archive",
      fileName: name,
      sizeBytes: 1000,
      durationSeconds: null,
      localPath: null,
    },
  });

function rig(sentByDaemon: string[] = []) {
  h = createHarness();
  const deleter = new OwnerMessageDeleter({
    selfJid: () => OWN_JID,
    message: (chat, id) => h?.store.getMessage(chat, id) ?? null,
    sentByDaemon: (_chat, id) => sentByDaemon.includes(id),
    recent: (chat, opts) =>
      h?.store.queryMessages({
        chatJid: chat,
        fromMe: true,
        ...(opts.kind ? { kind: opts.kind } : {}),
        limit: opts.limit,
        order: "desc",
      }) ?? [],
    remove: (id) => h?.service.deleteOwnSelfMessage(id) as Promise<Message>,
    timeZone: () => "America/Sao_Paulo",
  });
  return { deleter, harness: h };
}

describe("wa_delete_owner_message", () => {
  it("Given a document the owner sent himself, When it is deleted, Then it goes on his side only and the result names kind, time and file", async () => {
    const { deleter, harness } = rig();
    harness.store.upsertMessages([apk("APK1")]);
    const out = await deleter.delete("APK1");
    expect(out).toMatchObject({
      status: "deleted",
      id: "APK1",
      kind: "document",
      untrusted_file_name: "app-release.apk",
      scope: "owner_side_only",
    });
    expect(out.at).toMatch(/^\d{4}-\d{2}-\d{2}/);
    const calls = harness.driver.callsTo("deleteMessage");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[2]).toBe(false);
    expect(harness.store.getMessage(OWN_JID, "APK1")?.deleted).toBe(true);
    expect(harness.store.listAudit(5).find((a) => a.action === "owner_self_delete")).toMatchObject({
      outcome: "ok",
      detail: "kind=document",
    });
  });

  it("Given a message the daemon sent in the own chat, When it is deleted, Then it is refused and the driver is not called", async () => {
    const { deleter, harness } = rig(["BOT1"]);
    harness.store.upsertMessages([
      incoming(OWN_JID, "reply", { id: "BOT1", fromMe: true, senderJid: OWN_JID }),
    ]);
    await expect(deleter.delete("BOT1")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(harness.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("Given an id that exists only in another chat, When it is deleted, Then it is not found in the own chat and nothing is deleted", async () => {
    const { deleter, harness } = rig();
    harness.store.upsertMessages([incoming(OTHER_JID, "hi", { id: "OTHER1", fromMe: true })]);
    await expect(deleter.delete("OTHER1")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(harness.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("Given a message someone else sent in the own chat, When it is deleted, Then it is refused", async () => {
    const { deleter, harness } = rig();
    harness.store.upsertMessages([incoming(OWN_JID, "x", { id: "IN1", fromMe: false })]);
    await expect(deleter.delete("IN1")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(harness.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("Given read-only mode and dry-run, When the owner's own message is deleted, Then it still goes (nothing reaches a third party)", async () => {
    h = createHarness({ policy: { mode: "readonly", allowedRecipients: [], dryRun: true } });
    const deleter = new OwnerMessageDeleter({
      selfJid: () => OWN_JID,
      message: (c, i) => h?.store.getMessage(c, i) ?? null,
      sentByDaemon: () => false,
      recent: () => [],
      remove: (id) => h?.service.deleteOwnSelfMessage(id) as Promise<Message>,
      timeZone: () => null,
    });
    h.store.upsertMessages([apk("APK2")]);
    await deleter.delete("APK2");
    expect(h.driver.callsTo("deleteMessage")).toHaveLength(1);
  });

  it("Given no binding, When the route is called, Then it answers UNSUPPORTED", async () => {
    const route = ownerDeleteModule.rpcRoutes?.deleteOwnerMessage;
    await expect(route?.call({ messageId: "A1" }, { actor: "assistant" } as never)).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("Given a chat argument, When the input is parsed, Then it is rejected: the chat is not a parameter", () => {
    const route = ownerDeleteModule.rpcRoutes?.deleteOwnerMessage;
    expect(route?.schema.safeParse({ messageId: "A1", chat: OTHER_JID }).success).toBe(false);
    expect(route?.schema.safeParse({ messageId: "A1", forEveryone: true }).success).toBe(false);
  });
});

describe("wa_list_owner_messages", () => {
  it("Given documents and replies in the own chat, When listed by kind, Then only the owner's own documents come, newest first, without the daemon's", () => {
    const { deleter, harness } = rig(["BOT2"]);
    harness.store.upsertMessages([
      apk("OLD", "old.apk"),
      apk("NEW", "new.apk"),
      incoming(OWN_JID, "note", { id: "TXT", fromMe: true, senderJid: OWN_JID }),
      { ...apk("BOT2"), kind: "document" },
    ]);
    const out = deleter.list({ kind: "document" });
    expect(out.chat).toBe("own");
    expect(out.items.map((i) => i.id)).toEqual(["NEW", "OLD"]);
    expect(out.items[0]).toMatchObject({ kind: "document", untrusted_file_name: "new.apk" });
  });
});
