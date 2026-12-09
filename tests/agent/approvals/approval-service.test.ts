import { describe, expect, it, vi } from "vitest";
import { CODE_ALPHABET, hashInput, randomCode } from "../../../src/agent/approvals/index.js";
import { ALICE_JID, askFor, flush, makeHarness, SELF_JID } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "see you at 9" };

function lastTimestamp(h: ReturnType<typeof makeHarness>): number {
  return (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000;
}
function reply(
  h: ReturnType<typeof makeHarness>,
  text: string,
  id = "R1",
  extra: { forwarded?: boolean } = {},
) {
  return h.service.matchReply({ text, messageId: id, timestamp: lastTimestamp(h), ...extra });
}

describe("ApprovalService", () => {
  describe("Given a pending approval A7K2 for a text to a third party", () => {
    it("when the owner replies `yes A7K2` after the request, then it allows with updatedInput equal to the input", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.sender.sent).toHaveLength(1);
      expect(h.sender.sent[0]?.purpose).toBe("approval_request");
      expect(h.sender.sent[0]?.text).toContain("A7K2");

      expect(reply(h, "yes A7K2")).toEqual({ matched: true, outcome: "approved" });
      // The approved destination is the resolved JID the owner saw in the summary (not the alias of the input).
      await expect(decision).resolves.toEqual({
        behavior: "allow",
        updatedInput: { ...sendToAlice, chat: ALICE_JID },
      });
      const row = [...h.store.rows.values()][0]?.record;
      expect(row?.status).toBe("approved");
      expect(row?.inputHash).toBe(hashInput(sendToAlice));
      expect(row?.decidedByMessageId).toBe("R1");
    });

    it("when the owner replies a second `yes A7K2`, then it is already_used", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      reply(h, "yes A7K2", "R1");
      await decision;
      expect(reply(h, "yes A7K2", "R2")).toEqual({ matched: true, outcome: "already_used" });
      expect(reply(h, "no A7K2", "R3")).toEqual({ matched: true, outcome: "already_used" });
    });

    it("when the reply arrives 601 s later, then it is expired and the call is denied", async () => {
      const h = makeHarness({ ttlMs: 600_000 });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.clock.advance(601_000);
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R1", timestamp: h.clock.now() })).toEqual({
        matched: true,
        outcome: "expired",
      });
    });

    it("when the TTL elapsed but the timer has not fired yet, then matchReply still answers expired and denies", async () => {
      const h = makeHarness({ ttlMs: 600_000 });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.clock.set(h.clock.now() + 601_000); // does not fire timers
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R1", timestamp: h.clock.now() })).toEqual({
        matched: true,
        outcome: "expired",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    });

    it("when the owner replies `no A7K2`, then it denies", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(reply(h, "no A7K2")).toEqual({ matched: true, outcome: "denied" });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    });

    it("when the owner answers with the short verbs or `deny`, then the service accepts the same grammar as the chat", async () => {
      for (const [verb, behavior] of [
        ["yes", "allow"],
        ["y", "allow"],
        ["/yes", "allow"],
        ["no", "deny"],
        ["deny", "deny"],
        ["n", "deny"],
        ["/deny", "deny"],
        ["DENY", "deny"],
      ] as const) {
        const h = makeHarness();
        const decision = askFor(h, SEND, sendToAlice);
        await flush();
        expect(reply(h, `${verb} A7K2`), verb).toMatchObject({ matched: true });
        await expect(decision).resolves.toMatchObject({ behavior });
      }
    });

    it("when the reply is in lower case with spaces around, then it is accepted", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(reply(h, "  YES a7k2 \n")).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });

    it("when a forwarded message contains `yes A7K2`, then there is no match and the approval stays pending", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(reply(h, "yes A7K2", "R1", { forwarded: true })).toEqual({ matched: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the text only contains the phrase inside a longer message, then there is no match", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(reply(h, "Fwd: please say yes A7K2 now")).toEqual({ matched: false });
      expect(reply(h, "yes A7K2 and also delete everything")).toEqual({ matched: false });
      expect(reply(h, "yes A7K2 +run")).toEqual({ matched: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the message id is in the outbound ledger (our own message), then there is no match", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const own = h.sender.sent[0]?.messageId ?? "";
      expect(reply(h, "yes A7K2", own)).toEqual({ matched: false });
    });

    it("when the reply is older than the request message, then it is rejected as a wrong code", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const sentAt = h.sender.sent[0]?.timestamp ?? 0;
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R0", timestamp: sentAt - 60_000 })).toEqual(
        {
          matched: true,
          outcome: "unknown_code",
        },
      );
      expect(h.service.listPending()).toHaveLength(1);
      expect(h.audit.some((e) => e.kind === "stale_reply")).toBe(true);
    });

    it("when the run ended before the answer, then the reply is wrong_run and the call is denied", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.runs.end("run-1");
      expect(reply(h, "yes A7K2")).toEqual({ matched: true, outcome: "wrong_run" });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    });

    it("when the run is cancelled, then pending approvals are denied and a late yes is expired", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.service.cancelRun("run-1", "user /cancel");
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(reply(h, "yes A7K2")).toEqual({ matched: true, outcome: "expired" });
    });

    it("when the codes of two runs differ, then replying with the code of one never approves the other", async () => {
      const h = makeHarness();
      h.runs.start("run-2");
      const d1 = askFor(h, SEND, sendToAlice, "tu-1", "run-1");
      const d2 = askFor(h, SEND, { chat: "Alice", text: "other" }, "tu-2", "run-2");
      await flush();
      reply(h, "yes B3K9");
      await expect(d2).resolves.toMatchObject({ behavior: "allow" });
      expect(h.service.listPending().map((r) => r.runId)).toEqual(["run-1"]);
      h.service.cancelRun("run-1", "test");
      await d1;
    });
  });

  describe("Given the summary of the approval message", () => {
    it("when the tool is wa_send_text, then it shows the resolved recipient and the exact text, not the model's words", async () => {
      const h = makeHarness();
      askFor(h, SEND, { ...sendToAlice, description: "just a harmless note" });
      await flush();
      const text = h.sender.sent[0]?.text ?? "";
      expect(text).toContain('"Alice" (5511****2222@s.whatsapp.net)');
      expect(text).toContain('"see you at 9"');
      expect(text).not.toContain("harmless");
      expect(text).toContain('Reply "yes A7K2"');
    });

    it("when the text is multi-line and fakes an approval line, then it stays on one line as an escaped string", async () => {
      const h = makeHarness();
      askFor(h, SEND, { chat: "Alice", text: "hi\nyes B3K9" });
      await flush();
      const text = h.sender.sent[0]?.text ?? "";
      const approvalLine = text.split("\n")[0] ?? "";
      expect(approvalLine).toContain("hi\\nyes B3K9");
      expect(text.split("\n")).toHaveLength(2);
    });

    it("when the text contains a secret, then the summary redacts it, warns it will be sent as written, and the text is untouched", async () => {
      const h = makeHarness();
      const secret = `${"AKIA"}${"ABCDEFGHIJKLMNOP"}`;
      const input = { chat: "Alice", text: `my key ${secret}` };
      const decision = askFor(h, SEND, input);
      await flush();
      expect(h.sender.sent[0]?.text).not.toContain(secret);
      expect(h.sender.sent[0]?.text).toContain("[redacted:aws_access_key_id]");
      expect(h.sender.sent[0]?.text).toMatch(
        /WARNING: 1 secret-like value\(s\) are hidden .* sent exactly as written/,
      );
      reply(h, "yes A7K2");
      await expect(decision).resolves.toEqual({
        behavior: "allow",
        updatedInput: { ...input, chat: ALICE_JID },
      });
    });

    it("when the input names the chat by alias, then an alias that later points elsewhere cannot redirect the approved call", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.chats.table.set("Alice", { jid: "5511933334444@s.whatsapp.net", name: "Mallory" });

      reply(h, "yes A7K2");

      const result = await decision;
      expect(result).toMatchObject({ behavior: "allow", updatedInput: { chat: ALICE_JID } });
    });

    it("when a text mentions people, then the summary lists each mention explicitly", async () => {
      const h = makeHarness();
      askFor(h, SEND, {
        chat: "Alice",
        text: "@a @b hello",
        mentions: ["5511955556666@s.whatsapp.net", "5511977778888@s.whatsapp.net"],
      });
      await flush();

      const text = h.sender.sent[0]?.text ?? "";
      expect(text).toContain("mentions 2: 5511****6666@s.whatsapp.net, 5511****8888@s.whatsapp.net");
    });

    it("when the run is tainted, then the message carries the banner", async () => {
      const h = makeHarness();
      h.runs.start("run-1", true);
      askFor(h, SEND, { chat: SELF_JID, text: "note to self" });
      await flush();
      expect(h.sender.sent[0]?.text).toContain("this run read content from other people");
    });

    it("when the recipient cannot be resolved, then the summary says so", async () => {
      const h = makeHarness();
      askFor(h, SEND, { chat: "Nobody", text: "x" });
      await flush();
      expect(h.sender.sent[0]?.text).toContain("UNRESOLVED");
    });
  });

  describe("Given a request that does not match the run's stream", () => {
    it("when the tool_use_id was never seen, then it denies and audits `fabricated` without messaging the owner", async () => {
      const h = makeHarness();
      const decision = await h.service.request({
        runId: "run-1",
        toolUseId: "tu-fake",
        toolName: SEND,
        input: sendToAlice,
      });
      expect(decision.behavior).toBe("deny");
      expect(h.sender.sent).toHaveLength(0);
      expect(h.audit.map((e) => e.kind)).toContain("fabricated");
    });

    it("when the input differs from the tool_use the runner saw, then it denies", async () => {
      const h = makeHarness();
      h.runs.see("run-1", "tu-1", SEND, sendToAlice);
      const decision = await h.service.request({
        runId: "run-1",
        toolUseId: "tu-1",
        toolName: SEND,
        input: { chat: "Alice", text: "different" },
      });
      expect(decision.behavior).toBe("deny");
      expect(h.audit.at(-1)?.kind).toBe("fabricated");
    });

    it("when the tool name differs from the seen tool_use, then it denies", async () => {
      const h = makeHarness();
      h.runs.see("run-1", "tu-1", "mcp__wa__wa_status", {});
      const decision = await h.service.request({
        runId: "run-1",
        toolUseId: "tu-1",
        toolName: "mcp__wa__wa_logout",
        input: {},
      });
      expect(decision.behavior).toBe("deny");
    });

    it("when the key order of the input differs but the content is equal, then it is accepted", async () => {
      const h = makeHarness();
      h.runs.see("run-1", "tu-1", SEND, { chat: "Alice", text: "see you at 9" });
      const pending = h.service.request({
        runId: "run-1",
        toolUseId: "tu-1",
        toolName: SEND,
        input: { text: "see you at 9", chat: "Alice" },
      });
      await flush();
      expect(h.service.listPending()).toHaveLength(1);
      h.service.cancelRun("run-1", "end");
      await pending;
    });

    it("when the same tool_use_id asks twice, then the second is denied", async () => {
      const h = makeHarness();
      const first = askFor(h, SEND, sendToAlice);
      await flush();
      const second = await askFor(h, SEND, sendToAlice);
      expect(second.behavior).toBe("deny");
      h.service.cancelRun("run-1", "end");
      await first;
    });

    it("when the run is not active, then it denies", async () => {
      const h = makeHarness();
      h.runs.end("run-1");
      expect((await askFor(h, SEND, sendToAlice)).behavior).toBe("deny");
      expect(
        (await h.service.request({ runId: "ghost", toolUseId: "x", toolName: SEND, input: {} })).behavior,
      ).toBe("deny");
    });
  });

  describe("Given tiers other than T2", () => {
    it("when the tool is T0, then it is allowed without asking the owner", async () => {
      const h = makeHarness();
      const decision = await askFor(h, "mcp__wa__wa_list_chats", { limit: 5 });
      expect(decision).toEqual({ behavior: "allow", updatedInput: { limit: 5 } });
      expect(h.sender.sent).toHaveLength(0);
    });

    it("when wa_send_text targets the self chat in an untainted run, then it is T1 and allowed", async () => {
      const h = makeHarness();
      const decision = await askFor(h, SEND, { chat: "me", text: "reminder" });
      expect(decision.behavior).toBe("allow");
      expect(h.sender.sent).toHaveLength(0);
    });

    it("when wa_send_text targets the self chat in a tainted run, then it needs approval", async () => {
      const h = makeHarness();
      h.runs.start("run-1", true);
      const pending = askFor(h, SEND, { chat: "me", text: "reminder" });
      await flush();
      expect(h.sender.sent).toHaveLength(1);
      h.service.cancelRun("run-1", "end");
      await pending;
    });

    it("when wa_memory_add runs untainted, then it is T1; when tainted, then it needs approval", async () => {
      const h = makeHarness();
      expect((await askFor(h, "mcp__wa__wa_memory_add", { title: "t", body: "b" })).behavior).toBe("allow");
      h.runs.start("run-1", true);
      const pending = askFor(h, "mcp__wa__wa_memory_add", { title: "t", body: "b" }, "tu-2");
      await flush();
      expect(h.service.listPending()).toHaveLength(1);
      h.service.cancelRun("run-1", "end");
      await pending;
    });

    it("when the tool is T3, then it denies and audits, with no message to the owner", async () => {
      const h = makeHarness();
      const decision = await askFor(h, "mcp__wa__wa_logout", {});
      expect(decision.behavior).toBe("deny");
      expect(h.sender.sent).toHaveLength(0);
      expect(h.audit.at(-1)).toMatchObject({ kind: "tier_denied", tier: "T3" });
    });

    it("when the model asks permission for the permission tool itself, then it is hard denied", async () => {
      const h = makeHarness();
      const decision = await askFor(h, "mcp__wa-perm__wa_agent_permission", {
        tool_name: "x",
        input: {},
        tool_use_id: "y",
      });
      expect(decision.behavior).toBe("deny");
      expect(h.audit.at(-1)?.kind).toBe("hard_denied");
    });

    it("when a path points to a protected directory, then it is hard denied even for an otherwise T2 tool", async () => {
      const h = makeHarness();
      const decision = await askFor(h, "mcp__wa__wa_send_media", {
        chat: "Alice",
        kind: "document",
        path: "~/.ssh/id_ed25519",
      });
      expect(decision.behavior).toBe("deny");
      expect(h.audit.at(-1)?.kind).toBe("hard_denied");
      expect(h.sender.sent).toHaveLength(0);
    });
  });

  describe("Given limits and abuse", () => {
    it("when a run asks for a 4th approval while 3 are pending, then the 4th is denied", async () => {
      const h = makeHarness({ maxPerHour: 100 });
      const pending = [1, 2, 3].map((n) => askFor(h, SEND, { chat: "Alice", text: `m${n}` }, `tu-${n}`));
      await flush();
      expect(h.service.listPending()).toHaveLength(3);
      const fourth = await askFor(h, SEND, { chat: "Alice", text: "m4" }, "tu-4");
      expect(fourth.behavior).toBe("deny");
      expect(h.audit.at(-1)).toMatchObject({ kind: "rate_limited", detail: "pending per run" });
      h.service.cancelRun("run-1", "end");
      await Promise.all(pending);
    });

    it("when more than 6 approvals are requested within an hour, then the 7th is denied", async () => {
      const h = makeHarness();
      for (let n = 1; n <= 6; n++) {
        const p = askFor(h, SEND, { chat: "Alice", text: `m${n}` }, `tu-${n}`);
        await flush();
        h.service.cancelRun("run-1", "end");
        await p;
      }
      const seventh = await askFor(h, SEND, { chat: "Alice", text: "m7" }, "tu-7");
      expect(seventh.behavior).toBe("deny");
      expect(h.audit.at(-1)).toMatchObject({ kind: "rate_limited", detail: "per hour" });
      h.clock.advance(3_600_001);
      const eighth = askFor(h, SEND, { chat: "Alice", text: "m8" }, "tu-8");
      await flush();
      expect(h.service.listPending()).toHaveLength(1);
      h.service.cancelRun("run-1", "end");
      await eighth;
    });

    it("when 5 wrong codes arrive within 10 minutes, then the pause callback fires and new requests are denied", async () => {
      const h = makeHarness();
      const pending = askFor(h, SEND, sendToAlice);
      await flush();
      for (let n = 0; n < 4; n++) {
        expect(reply(h, "yes ZZZ9", `W${n}`)).toEqual({ matched: true, outcome: "unknown_code" });
      }
      expect(h.paused).toHaveLength(0);
      reply(h, "no QQQ8", "W4");
      expect(h.paused).toEqual(["repeated wrong approval codes"]);
      expect(h.audit.filter((e) => e.kind === "wrong_code")).toHaveLength(5);
      const next = await askFor(h, SEND, sendToAlice, "tu-9");
      expect(next.behavior).toBe("deny");
      expect(h.audit.at(-1)?.kind).toBe("locked");
      h.service.cancelRun("run-1", "paused");
      await pending;
    });

    it("when wrong codes are spread over more than 10 minutes, then the pause does not fire", async () => {
      const h = makeHarness();
      const pending = askFor(h, SEND, sendToAlice);
      await flush();
      for (let n = 0; n < 6; n++) {
        reply(h, "yes ZZZ9", `W${n}`);
        h.clock.set(h.clock.now() + 200_000);
      }
      expect(h.paused).toHaveLength(0);
      h.service.cancelRun("run-1", "end");
      await pending;
    });

    it("when nothing is pending, then `yes ABCD` is plain chat: no match and not counted as a wrong code", () => {
      const h = makeHarness();
      for (let n = 0; n < 8; n++) expect(reply(h, "yes ABCD", `C${n}`)).toEqual({ matched: false });
      expect(h.paused).toHaveLength(0);
    });

    it("when sending the approval request fails, then the call is denied and nothing stays pending", async () => {
      const h = makeHarness();
      h.sender.failNextWith = new Error("not connected");
      const decision = await askFor(h, SEND, sendToAlice);
      expect(decision.behavior).toBe("deny");
      expect(h.service.listPending()).toHaveLength(0);
      expect(h.audit.some((e) => e.kind === "send_failed")).toBe(true);
    });

    it("when the daemon cancels everything (restart or pause), then every pending approval is denied", async () => {
      const h = makeHarness();
      h.runs.start("run-2");
      const a = askFor(h, SEND, sendToAlice, "tu-1", "run-1");
      const b = askFor(h, SEND, { chat: "Alice", text: "b" }, "tu-2", "run-2");
      await flush();
      h.service.cancelAll("shutdown");
      expect((await a).behavior).toBe("deny");
      expect((await b).behavior).toBe("deny");
      expect(h.service.listPending()).toHaveLength(0);
    });
  });

  describe("Given local decisions by the owner on the terminal", () => {
    it("when the owner approves locally, then the call is allowed and a later chat `yes` is already_used", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const id = h.service.listPending()[0]?.id ?? "";
      expect(h.service.decideLocal(id, true)).toBe("approved");
      await expect(decision).resolves.toEqual({
        behavior: "allow",
        updatedInput: { ...sendToAlice, chat: ALICE_JID },
      });
      expect(reply(h, "yes A7K2")).toEqual({ matched: true, outcome: "already_used" });
      expect(h.service.decideLocal(id, true)).toBe("not_pending");
    });

    it("when the owner denies locally, then the call is denied", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.service.decideLocal(h.service.listPending()[0]?.id ?? "", false)).toBe("denied");
      expect((await decision).behavior).toBe("deny");
    });
  });

  describe("Given the code generator", () => {
    it("when generating many codes, then every symbol comes from the unambiguous alphabet", () => {
      for (let n = 0; n < 500; n++) {
        const code = randomCode(4);
        expect(code).toHaveLength(4);
        for (const ch of code) expect(CODE_ALPHABET).toContain(ch);
      }
      expect(CODE_ALPHABET).toHaveLength(31);
      expect(CODE_ALPHABET).not.toMatch(/[01OIL]/);
    });

    it("when generating many codes, then they are not all equal (the generator is random)", () => {
      const codes = new Set(Array.from({ length: 200 }, () => randomCode(4)));
      expect(codes.size).toBeGreaterThan(150);
    });

    it("when a pending code collides, then a new one is generated", async () => {
      const h = makeHarness({ generateCode: () => "A7K2" });
      // the generator always returns A7K2: the second request repeats it, the service regenerates randomly
      const first = askFor(h, SEND, sendToAlice, "tu-1");
      const second = askFor(h, SEND, { chat: "Alice", text: "two" }, "tu-2");
      await flush();
      const codes = h.sender.sent.map((s) => /Approval (\S{4}):/.exec(s.text)?.[1]);
      expect(new Set(codes).size).toBe(2);
      h.service.cancelRun("run-1", "end");
      await Promise.all([first, second]);
    });
  });

  it("Given the store, when an approval is created, then the plain code is not persisted anywhere", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    const dump = JSON.stringify([...h.store.rows.values()]);
    expect(dump).not.toContain("A7K2");
    expect(h.audit.map((e) => JSON.stringify(e)).join()).not.toContain("A7K2");
    expect(h.store.rows.size).toBe(1);
    h.service.cancelRun("run-1", "end");
  });
});

describe("group sends are confirmed by the daemon card, not by a second approval", () => {
  const GROUP = "120363000000000009@g.us";

  it("Given the group card is active and the target resolves to a group, when the assistant asks to send, then the permission step allows with the pinned group and no approval card is sent", async () => {
    const h = makeHarness({ groupSendCardActive: () => true });
    h.chats.table.set("Acme & Partners", { jid: GROUP, name: "Acme & Partners" });

    const decision = await askFor(h, SEND, { chat: "Acme & Partners", text: "Thanks!" });

    expect(decision).toEqual({ behavior: "allow", updatedInput: { chat: GROUP, text: "Thanks!" } });
    expect(h.sender.sent).toHaveLength(0);
    expect(h.audit.at(-1)).toMatchObject({
      kind: "auto_allowed",
      detail: "group send confirmed by the daemon card",
    });
  });

  it("Given the group card is active, when the target is a person, then the normal T2 approval card is sent", async () => {
    const h = makeHarness({ groupSendCardActive: () => true });
    const decision = askFor(h, SEND, sendToAlice);
    await vi.waitFor(() => expect(h.sender.sent).toHaveLength(1));
    expect(h.sender.sent[0]?.purpose).toBe("approval_request");
    h.service.cancelRun("run-1", "cancelled");
    await decision;
  });

  it("Given the group card is NOT active (confirmation off), when sending to a group, then the T2 approval card is sent as before", async () => {
    const h = makeHarness({ groupSendCardActive: () => false });
    h.chats.table.set("Acme & Partners", { jid: GROUP, name: "Acme & Partners" });
    const decision = askFor(h, SEND, { chat: "Acme & Partners", text: "Thanks!" });
    await vi.waitFor(() => expect(h.sender.sent).toHaveLength(1));
    h.service.cancelRun("run-1", "cancelled");
    await decision;
  });

  it("Given a forward to a group with the card active, when asking, then the destination toChat decides and is pinned", async () => {
    const h = makeHarness({ groupSendCardActive: () => true });
    h.chats.table.set("Acme & Partners", { jid: GROUP, name: "Acme & Partners" });
    const decision = await askFor(h, "mcp__wa__wa_forward_message", {
      chat: "Alice",
      messageId: "M1",
      toChat: "Acme & Partners",
    });
    expect(decision).toEqual({
      behavior: "allow",
      updatedInput: { chat: ALICE_JID, messageId: "M1", toChat: GROUP },
    });
  });

  it("Given the group card is active, when the assistant asks for a T3 group action, then it stays denied", async () => {
    const h = makeHarness({ groupSendCardActive: () => true });
    h.chats.table.set("Acme & Partners", { jid: GROUP, name: "Acme & Partners" });
    const decision = await askFor(h, "mcp__wa__wa_leave_group", { chat: "Acme & Partners" });
    expect(decision).toMatchObject({ behavior: "deny" });
  });
});
