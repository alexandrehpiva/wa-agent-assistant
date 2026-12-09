import { afterEach, describe, expect, it, vi } from "vitest";
import type { PolicyConfig, WaError } from "../../src/core/types.js";
import { runWithActor } from "../../src/service/actor-context.js";
import type { Logger } from "../../src/service/ports.js";
import { ALLOWED_JID, createHarness, type Harness, incoming, OTHER_JID } from "../helpers/harness.js";

let h: Harness;
afterEach(() => h?.cleanup());

function build(policy: Partial<PolicyConfig> = {}, logger?: Logger): Harness {
  const harness = createHarness({ policy: { allowedRecipients: [ALLOWED_JID], ...policy }, logger });
  harness.driver.emit({
    type: "chats_upsert",
    chats: [{ jid: ALLOWED_JID, kind: "user", name: "Alice" }] as never,
  });
  return harness;
}

function seedIncoming(harness: Harness, text = "hello"): string {
  const message = incoming(ALLOWED_JID, text);
  harness.driver.emit({ type: "messages_upsert", messages: [message], history: false });
  return message.id;
}

async function denial(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    return error as WaError;
  }
  throw new Error("expected a rejection");
}

describe("actor-aware human-only actions", () => {
  it("given the mcp actor, when calling logout, then it is denied naming wa logout and the driver is untouched", async () => {
    h = build();
    const error = await denial(runWithActor("mcp", () => h.service.logout()));
    expect(error.code).toBe("POLICY_DENIED");
    expect(error.message).toMatch(/wa logout/);
    expect(h.driver.callsTo("logout")).toHaveLength(0);
    expect((await h.service.status()).state).toBe("connected");
    expect(h.store.listAudit(1)[0]).toMatchObject({ action: "logout", actor: "mcp", outcome: "denied" });
  });

  it("given the cli actor, when calling logout, then it runs and the audit records actor cli", async () => {
    h = build();
    await runWithActor("cli", () => h.service.logout());
    expect(h.driver.callsTo("logout")).toHaveLength(1);
    expect(h.store.listAudit(1)[0]).toMatchObject({ action: "logout", actor: "cli", outcome: "ok" });
  });

  it("given a draft in draft mode, when the mcp actor confirms it, then it is denied and the draft stays pending", async () => {
    h = build({ mode: "draft" });
    const draft = await runWithActor("mcp", () =>
      h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "hi" } }),
    );
    const error = await denial(runWithActor("mcp", () => h.service.confirmDraft({ draftId: draft.id })));
    expect(error.code).toBe("POLICY_DENIED");
    expect(error.message).toMatch(/agentMayConfirmDrafts/);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.getDraft(draft.id)?.status).toBe("pending");
    expect(h.store.listAudit(1)[0]).toMatchObject({ action: "send_draft", actor: "mcp", outcome: "denied" });
  });

  it("given the cli actor, when confirming a draft, then it is sent", async () => {
    h = build({ mode: "draft" });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "hi" } });
    const result = await runWithActor("cli", () => h.service.confirmDraft({ draftId: draft.id }));
    expect(result.outcome).toBe("sent");
    expect(h.store.listAudit(1)[0]).toMatchObject({ actor: "cli", outcome: "ok" });
  });

  it("given agentMayConfirmDrafts true, when the mcp actor confirms, then it is sent", async () => {
    h = build({ mode: "draft", agentMayConfirmDrafts: true });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "hi" } });
    const result = await runWithActor("mcp", () => h.service.confirmDraft({ draftId: draft.id }));
    expect(result.outcome).toBe("sent");
  });
});

describe("durable audit around sends", () => {
  it("given a send, when the driver is called, then a pending audit row already exists and is finalized as ok afterwards", async () => {
    h = build();
    let during: string[] = [];
    h.driver.sendText = async () => {
      during = h.store.listAudit(5).map((a) => `${a.action}:${a.outcome}`);
      return { id: "S1", timestamp: 1_700_000_000_000 };
    };
    await h.service.sendText({ chat: ALLOWED_JID, text: "x" });
    expect(during).toEqual(["send_text:pending"]);
    const rows = h.store.listAudit(5);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("ok");
  });

  it("given a driver failure, when sending, then the same row ends as error and no longer counts", async () => {
    h = build();
    h.driver.failWith = new Error("boom");
    await denial(h.service.sendText({ chat: ALLOWED_JID, text: "x" }));
    const rows = h.store.listAudit(5);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("error");
    expect(h.store.countSends(0)).toBe(0);
  });

  it("given finalization fails after the send, when sending, then the result is returned, an error is logged and the row stays pending and counted", async () => {
    const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    h = build({}, logger);
    h.store.updateAudit = () => {
      throw new Error("disk full");
    };
    const result = await h.service.sendText({ chat: ALLOWED_JID, text: "x" });
    expect(result.outcome).toBe("sent");
    expect(logger.error).toHaveBeenCalledOnce();
    expect(h.store.listAudit(5)[0]?.outcome).toBe("pending");
    expect(h.store.countSends(0)).toBe(1);
  });

  it("given a pending row left by a crash, when the minute limit is 1, then the next send is rate limited", async () => {
    h = build({
      rateLimits: {
        perMinute: 1,
        perHour: 60,
        perDay: 300,
        perChatPerMinute: 3,
        interactionsPerMinute: 30,
        jitterMinMs: 0,
        jitterMaxMs: 0,
      },
    });
    const realUpdate = h.store.updateAudit.bind(h.store);
    h.store.updateAudit = () => {
      throw new Error("crash before finalize");
    };
    await h.service.sendText({ chat: ALLOWED_JID, text: "one" });
    h.store.updateAudit = realUpdate;
    const error = await denial(h.service.sendText({ chat: ALLOWED_JID, text: "two" }));
    expect(error.code).toBe("RATE_LIMITED");
  });

  it("given the pending row cannot be written, when sending, then nothing is sent", async () => {
    h = build();
    h.store.appendAudit = () => {
      throw new Error("db locked");
    };
    const error = await denial(h.service.sendText({ chat: ALLOWED_JID, text: "x" }));
    expect(error.code).toBe("INTERNAL");
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });
});

describe("interactions limiter", () => {
  const limits = {
    perMinute: 6,
    perHour: 60,
    perDay: 300,
    perChatPerMinute: 3,
    interactionsPerMinute: 2,
    jitterMinMs: 0,
    jitterMaxMs: 0,
  };

  it("given interactionsPerMinute 2, when reacting, typing and marking read, then the third is RATE_LIMITED and audited as denied", async () => {
    h = build({ mode: "interact", rateLimits: limits });
    const id = seedIncoming(h);
    await h.service.react({ chat: ALLOWED_JID, messageId: id, emoji: "👍" });
    await h.service.setTyping({ chat: ALLOWED_JID, state: "composing" });
    const error = await denial(h.service.markRead({ chat: ALLOWED_JID }));
    expect(error.code).toBe("RATE_LIMITED");
    expect(h.driver.callsTo("markRead")).toHaveLength(0);
    expect(h.store.listAudit(1)[0]).toMatchObject({ action: "mark_read", outcome: "denied" });
  });

  it("given the interactions limit is reached, when pinning a chat, then it is not limited", async () => {
    h = build({ mode: "interact", rateLimits: limits });
    const id = seedIncoming(h);
    await h.service.react({ chat: ALLOWED_JID, messageId: id, emoji: "👍" });
    await h.service.react({ chat: ALLOWED_JID, messageId: id, emoji: "🔥" });
    await h.service.pinChat({ chat: ALLOWED_JID, pinned: true });
    expect(h.driver.callsTo("pinChat")).toHaveLength(1);
  });

  it("given interact mode, when marking read a chat outside the allowlist, then it still works (documented as read receipts)", async () => {
    h = build({ mode: "interact" });
    await h.service.markRead({ chat: OTHER_JID });
    expect(h.driver.callsTo("markRead")).toHaveLength(1);
  });

  it("given readonly mode, when marking read, then it is denied by mode", async () => {
    h = build({ mode: "readonly" });
    const error = await denial(h.service.markRead({ chat: ALLOWED_JID }));
    expect(error.code).toBe("POLICY_DENIED");
  });
});

describe("logout privacy", () => {
  it("given stored raw messages, when logging out, then raw messages are purged but chat history stays", async () => {
    h = build();
    const id = seedIncoming(h, "keep me");
    h.store.putRaw(ALLOWED_JID, id, new Uint8Array([1, 2]), Date.now());
    await h.service.logout();
    expect(h.store.getRaw(ALLOWED_JID, id)).toBeNull();
    expect(h.store.getMessage(ALLOWED_JID, id)?.text).toBe("keep me");
  });

  it("given purgeData, when logging out, then local chats and messages are erased but the audit stays", async () => {
    h = build();
    seedIncoming(h);
    await h.service.logout({ purgeData: true });
    expect(h.store.messageCount()).toBe(0);
    expect(h.store.getChat(ALLOWED_JID)).toBeNull();
    expect(h.store.listAudit(5).some((a) => a.action === "logout" && a.outcome === "ok")).toBe(true);
  });

  it("given a denied logout, when the mcp actor tries purgeData, then nothing is erased", async () => {
    h = build();
    seedIncoming(h);
    await denial(runWithActor("mcp", () => h.service.logout({ purgeData: true })));
    expect(h.store.messageCount()).toBe(1);
  });

  it("given a pending long-poll, when logging out, then the poll returns promptly with no items", async () => {
    h = build();
    const pending = h.service.waitForMessages({ timeoutMs: 30_000 });
    await h.service.logout();
    const result = await Promise.race([
      pending,
      new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 1000)),
    ]);
    expect(result).not.toBe("stuck");
    expect((result as { items: unknown[] }).items).toEqual([]);
  });
});

describe("media download limits", () => {
  it("given policy.maxMediaBytes, when downloading, then the driver receives the byte cap and a timeout", async () => {
    h = build({ maxMediaBytes: 1234 });
    const message = incoming(ALLOWED_JID, "pic", {
      kind: "image",
      media: {
        mimetype: "image/jpeg",
        fileName: null,
        sizeBytes: null,
        durationSeconds: null,
        localPath: null,
      },
    });
    h.driver.emit({ type: "messages_upsert", messages: [message], history: false });
    await h.service.downloadMedia({ chat: ALLOWED_JID, messageId: message.id });
    const opts = h.driver.callsTo("downloadMedia")[0]?.args[2] as { maxBytes: number; timeoutMs: number };
    expect(opts.maxBytes).toBe(1234);
    expect(opts.timeoutMs).toBe(60_000);
  });
});

describe("pagination with equal timestamps", () => {
  it("given five messages with one timestamp, when paging with the cursor, then every message appears exactly once", async () => {
    h = build();
    const same = Array.from({ length: 5 }, (_, i) => incoming(ALLOWED_JID, `m${i}`, { timestamp: 9_000 }));
    h.driver.emit({ type: "messages_upsert", messages: same, history: false });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 6; i++) {
      const page = await h.service.listMessages({ chat: ALLOWED_JID, limit: 2, cursor });
      seen.push(...page.items.map((m) => m.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([...same].reverse().map((m) => m.id));
  });

  it("given three chats with one last-message time, when paging chats, then none is skipped", async () => {
    h = build();
    const jids = [
      "5511999990011@s.whatsapp.net",
      "5511999990012@s.whatsapp.net",
      "5511999990013@s.whatsapp.net",
    ];
    h.store.upsertChats(jids.map((jid) => ({ jid, lastMessageAt: 7_000 })));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await h.service.listChats({ limit: 1, cursor });
      seen.push(...page.items.map((c) => c.jid));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen.filter((j) => jids.includes(j)).sort()).toEqual(jids);
  });

  it("given a malformed cursor, when listing messages, then INVALID_INPUT", async () => {
    h = build();
    const error = await denial(h.service.listMessages({ chat: ALLOWED_JID, cursor: "not-a-cursor" }));
    expect(error.code).toBe("INVALID_INPUT");
  });
});

describe("durable rate-limit coverage of action names", () => {
  it("given every counted action, when it runs, then countSends grows by exactly one (renaming an action cannot silently escape the limit)", async () => {
    h = build({
      mode: "send",
      rateLimits: {
        perMinute: 100,
        perHour: 100,
        perDay: 100,
        perChatPerMinute: 100,
        interactionsPerMinute: 30,
        jitterMinMs: 0,
        jitterMaxMs: 0,
      },
    });
    const mine = incoming(ALLOWED_JID, "mine", { fromMe: true });
    const theirs = incoming(ALLOWED_JID, "theirs");
    h.driver.emit({ type: "messages_upsert", messages: [mine, theirs], history: false });
    const draft = await h.service.createDraft({ type: "text", input: { chat: ALLOWED_JID, text: "d" } });
    const actions: [string, () => Promise<unknown>][] = [
      ["sendText", () => h.service.sendText({ chat: ALLOWED_JID, text: "a" })],
      ["sendLocation", () => h.service.sendLocation({ chat: ALLOWED_JID, latitude: 1, longitude: 2 })],
      ["sendPoll", () => h.service.sendPoll({ chat: ALLOWED_JID, question: "q", options: ["a", "b"] })],
      [
        "sendContact",
        () =>
          h.service.sendContact({
            chat: ALLOWED_JID,
            contacts: [{ displayName: "B", phone: "+55 11 98888-7777" }],
          }),
      ],
      [
        "forwardMessage",
        () => h.service.forwardMessage({ chat: ALLOWED_JID, messageId: theirs.id, toChat: ALLOWED_JID }),
      ],
      ["editMessage", () => h.service.editMessage({ chat: ALLOWED_JID, messageId: mine.id, text: "e" })],
      [
        "deleteMessage",
        () => h.service.deleteMessage({ chat: ALLOWED_JID, messageId: mine.id, forEveryone: true }),
      ],
      ["confirmDraft", () => h.service.confirmDraft({ draftId: draft.id })],
    ];
    for (const [name, run] of actions) {
      const before = h.store.countSends(0);
      await run();
      expect(h.store.countSends(0), name).toBe(before + 1);
    }
  });
});
