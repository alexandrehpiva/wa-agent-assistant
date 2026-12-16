import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { runWithActor } from "../../src/service/actor-context.js";
import { FakeLedger } from "../helpers/fake-self-sender.js";
import { ALLOWED_JID, createHarness, type Harness, incoming, OWN_JID } from "../helpers/harness.js";

let h: Harness;
afterEach(() => h?.cleanup());

/** Harness with the own account on the allowlist (a generic send to the own chat goes through the policy). */
function setup(): { events: string[]; ledger: FakeLedger } {
  h = createHarness({ policy: { allowedRecipients: [ALLOWED_JID, OWN_JID] } });
  const events: string[] = [];
  const ledger = new FakeLedger(events);
  h.service.registerSelfChatSend((entry) => ledger.register({ ...entry, runId: null }));
  // The driver records on the SAME timeline when it is called.
  const original = h.driver.sendText.bind(h.driver);
  h.driver.sendText = async (jid, text, opts) => {
    events.push(`driver:${(opts as { messageId?: string } | undefined)?.messageId ?? "none"}`);
    return original(jid, text, opts);
  };
  return { events, ledger };
}

describe("WaService.sendSelfText", () => {
  it("given the self chat, when sending, then the ledger is registered BEFORE the driver call and the id is echoed", async () => {
    const { events, ledger } = setup();
    const result = await h.service.sendSelfText({ text: "🤖 hello", messageId: "3EB0AAAA1111" });
    expect(events).toEqual(["ledger:3EB0AAAA1111", "driver:3EB0AAAA1111"]);
    expect(result.id).toBe("3EB0AAAA1111");
    expect(ledger.has(OWN_JID, "3EB0AAAA1111")).toBe(true);
    expect(h.driver.callsTo("sendText")[0]?.args[0]).toBe(OWN_JID);
  });

  it("given a quoted message the daemon has, when sending, then the driver gets the quote; given one it does not have, then the reply still goes out without it", async () => {
    setup();
    h.store.upsertMessages([incoming(OWN_JID, "the question", { id: "OWNERMSG1" })]);
    await h.service.sendSelfText({ text: "🤖 a", messageId: "3EB0DDDD4444", quotedId: "OWNERMSG1" });
    await h.service.sendSelfText({ text: "🤖 b", messageId: "3EB0EEEE5555", quotedId: "GHOST" });
    const [quoted, unknown] = h.driver.callsTo("sendText");
    expect(quoted?.args[2]).toMatchObject({ quotedId: "OWNERMSG1" });
    expect(unknown?.args[2]).not.toHaveProperty("quotedId");
  });

  it("given a send, when it succeeds, then it is audited as assistant_reply by the assistant actor and stored locally", async () => {
    setup();
    await h.service.sendSelfText({ text: "🤖 hi", messageId: "3EB0BBBB2222" });
    const audit = h.store.listAudit(5).find((a) => a.action === "assistant_reply");
    expect(audit).toMatchObject({ actor: "assistant", outcome: "ok", chatJid: OWN_JID });
    expect(audit?.detail).not.toContain("hi");
    expect(h.store.getMessage(OWN_JID, "3EB0BBBB2222")?.text).toBe("hi");
  });

  it("given the ledger hook throws, when sending, then the driver is never called and the audit shows an error", async () => {
    setup();
    h.service.registerSelfChatSend(() => {
      throw new Error("ledger down");
    });
    await expect(h.service.sendSelfText({ text: "x", messageId: "3EB0CCCC3333" })).rejects.toMatchObject({
      code: "INTERNAL",
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.listAudit(5).find((a) => a.action === "assistant_reply")?.outcome).toBe("error");
  });

  it("given a limiter that rejects, when sending, then it is denied before any ledger or driver work", async () => {
    const { events } = setup();
    h.service.setSelfSendLimiter({
      check: () => {
        throw new WaError("RATE_LIMITED", "too many replies");
      },
    });
    await expect(h.service.sendSelfText({ text: "x", messageId: "3EB0DDDD4444" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(events).toEqual([]);
  });

  it("given an unsafe message id or empty text, when sending, then it is rejected", async () => {
    setup();
    await expect(h.service.sendSelfText({ text: "x", messageId: "bad id/!" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(h.service.sendSelfText({ text: "  ", messageId: "OK1" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("given dry-run, when sending, then nothing is sent or registered", async () => {
    h = createHarness({ policy: { dryRun: true } });
    const events: string[] = [];
    h.service.registerSelfChatSend((entry) => events.push(`ledger:${entry.messageId}`));
    const result = await h.service.sendSelfText({ text: "x", messageId: "3EB0EEEE5555" });
    expect(result.id).toBe("3EB0EEEE5555");
    expect(events).toEqual([]);
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.listAudit(5).find((a) => a.action === "assistant_reply")?.outcome).toBe("dry_run");
  });

  it("given the account is unknown, when sending, then it fails with NOT_CONNECTED", async () => {
    h = createHarness({ connected: false });
    await expect(h.service.sendSelfText({ text: "x", messageId: "OK2" })).rejects.toMatchObject({
      code: "NOT_CONNECTED",
    });
    expect(h.service.selfJid()).toBeNull();
  });
});

describe("generic sends that land in the self chat", () => {
  it("given sendText to the self chat, when sent, then an id is pre-assigned, registered before the driver and echoed", async () => {
    const { events, ledger } = setup();
    const result = await runWithActor("mcp", () =>
      h.service.sendText({ chat: OWN_JID, text: "note to self" }),
    );
    const driverEvent = events.find((e) => e.startsWith("driver:"));
    const id = driverEvent?.slice("driver:".length) ?? "";
    expect(id).toMatch(/^3EB0[0-9A-F]{32}$/);
    expect(events).toEqual([`ledger:${id}`, `driver:${id}`]);
    expect(result.messageId).toBe(id);
    expect(ledger.entries.get(`${OWN_JID}|${id}`)?.purpose).toBe("mcp_send");
  });

  it("given the owner (cli) sends to the self chat, when sent, then the ledger purpose is cli_send", async () => {
    const { ledger } = setup();
    await runWithActor("cli", () => h.service.sendText({ chat: OWN_JID, text: "mine" }));
    expect([...ledger.entries.values()].map((e) => e.purpose)).toEqual(["cli_send"]);
  });

  it("given a send to another chat, when sent, then no id is pre-assigned and the ledger is untouched", async () => {
    const { events } = setup();
    await h.service.sendText({ chat: ALLOWED_JID, text: "hi there" });
    expect(events).toEqual(["driver:none"]);
  });

  it("given a ledger hook that fails, when sending to the self chat, then the send is aborted", async () => {
    setup();
    h.service.registerSelfChatSend(() => {
      throw new Error("ledger down");
    });
    await expect(h.service.sendText({ chat: OWN_JID, text: "x" })).rejects.toMatchObject({
      code: "INTERNAL",
    });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });
});

describe("WaService.onInbound", () => {
  it("given a listener, when a message arrives, then it runs after persistence with the stored message", () => {
    h = createHarness();
    const seen: { stored: boolean; seq: number; history: boolean }[] = [];
    h.service.onInbound(({ message, history }) => {
      seen.push({
        stored: h.store.getMessage(message.chatJid, message.id) !== null,
        seq: message.seq,
        history,
      });
    });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "hello")], history: false });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "old")], history: true });
    expect(seen).toEqual([
      { stored: true, seq: expect.any(Number), history: false },
      { stored: true, seq: expect.any(Number), history: true },
    ]);
  });

  it("given a listener that throws, when a message arrives, then ingestion and other listeners are unaffected", () => {
    h = createHarness();
    let second = 0;
    h.service.onInbound(() => {
      throw new Error("boom");
    });
    h.service.onInbound(() => {
      second += 1;
    });
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "hello")], history: false });
    expect(second).toBe(1);
    expect(h.store.queryMessages({ chatJid: ALLOWED_JID, limit: 10 })).toHaveLength(1);
  });

  it("given an unsubscribed listener, when a message arrives, then it is not called", () => {
    h = createHarness();
    let calls = 0;
    const off = h.service.onInbound(() => {
      calls += 1;
    });
    off();
    h.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "hello")], history: false });
    expect(calls).toBe(0);
  });
});

describe("assistant actor on human-only actions", () => {
  it("given actor assistant, when calling logout, setAlias and confirmDraft, then each is denied like mcp", async () => {
    h = createHarness();
    const calls: (() => Promise<unknown>)[] = [
      () => h.service.logout(),
      () => h.service.setAlias({ alias: "x", chat: ALLOWED_JID }),
      () => h.service.confirmDraft({ draftId: "nope" }),
    ];
    for (const call of calls) {
      await expect(runWithActor("assistant", call)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    }
    expect(h.driver.callsTo("logout")).toHaveLength(0);
  });
});

describe("forwarded messages through the service", () => {
  it("given a forwarded incoming message, when persisted, then it is stored with forwarded true", () => {
    h = createHarness();
    h.driver.emit({
      type: "messages_upsert",
      messages: [incoming(ALLOWED_JID, "fwd", { forwarded: true, id: "FWD9" })],
      history: false,
    });
    expect(h.store.getMessage(ALLOWED_JID, "FWD9")?.forwarded).toBe(true);
  });
});
