/**
 * AC-C-02, 04, 05, 06, 17 to 21, 25 and 26 at the agent side of the chat: `ChatTurnPort` on a real pipeline, a real
 * approval service and the real code gate, with a scripted model and an in-memory SQLite database.
 */
import { describe, expect, it } from "vitest";
import { WebGate, WebTurn } from "../../../src/agent/channels/index.js";
import type { CodeIntakeEvent } from "../../../src/secrets/secret-screen.js";
import { counterAt, hotp } from "../../../src/secrets/totp.js";
import { MAX_FAILED_ATTEMPTS, MemoryTotpStateStore, TotpGate } from "../../../src/secrets/totp-gate.js";
import { FakeSeedKeychain } from "../../helpers/fake-keychain.js";
import { ownerRequestDetail } from "../../helpers/owner-request-detail.js";
import { candidate, flush } from "./helpers.js";
import {
  askDuringTurn,
  depsOf,
  request,
  SEND,
  sendToAlice,
  settle,
  setup,
  webTurnOf,
} from "./web-turn-fixture.js";

const SEED = Buffer.from("synthetic-seed-0001!!", "ascii").subarray(0, 20);

describe("ChatTurnPort.submit", () => {
  it("Given the chat is on, when the owner submits, then it is accepted at position 0 and the turn answers in the chat", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "all good" });
    const turn = new WebTurn({
      files: null,
      pipeline: s.h.pipeline,
      approvals: s.service,
      gate: null,
      conversations: s.h.store.conversations,
      clock: s.h.clock,
      config: () => s.h.config,
    });
    turn.registerChannel(s.web);

    const result = turn.submit(request("hello", "m1"));
    expect(result).toMatchObject({ accepted: true, queuePosition: 0 });
    await settle(s);

    expect(s.web.kinds()).toEqual(["queued", "started", "finished"]);
    expect(s.web.items.find((item) => item.kind === "text")).toMatchObject({ text: "all good" });
    expect(s.h.reply.sent).toHaveLength(0);
    expect(turn.state()).toMatchObject({
      status: "ready",
      turnId: null,
      pendingApprovals: [],
      pendingGate: null,
    });
  });

  it("Given a session report that went to WhatsApp, When it is copied to the panel, Then the chat gets it as an assistant message, and without a panel nothing happens", async () => {
    const s = setup();
    expect(await s.h.pipeline.mirrorToPanel("A sessão terminou: tudo certo")).toBe(false);
    webTurnOf(s).registerChannel(s.web);
    expect(await s.h.pipeline.mirrorToPanel("A sessão terminou: tudo certo")).toBe(true);
    expect(s.web.items.find((item) => item.kind === "text")).toMatchObject({
      text: "A sessão terminou: tudo certo",
    });
    expect(await s.h.pipeline.mirrorToPanel("  ")).toBe(false);
  });

  it("Given the same messageId twice, when the owner submits again, then it is the same turn and the model ran once", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "once" }, { text: "twice" });
    const turn = webTurnOf(s);
    const first = turn.submit(request("hello", "m1"));
    await settle(s);
    const second = turn.submit(request("hello", "m1"));
    await settle(s);
    expect(second).toEqual(first);
    expect(s.h.runner.requests).toHaveLength(1);
  });

  it("Given the chat is off, when the owner submits, then it is refused as disabled", () => {
    const s = setup({ config: { webChannel: { enabled: false } } });
    const turn = webTurnOf(s);
    expect(turn.submit(request("hello", "m1"))).toEqual({ accepted: false, reason: "disabled" });
  });

  it("Given empty or oversized text, when it is submitted, then it is refused before the pipeline", () => {
    const s = setup();
    const turn = webTurnOf(s);
    expect(turn.submit(request("   ", "m1"))).toEqual({ accepted: false, reason: "empty" });
    expect(turn.submit(request("x".repeat(8001), "m2"))).toEqual({ accepted: false, reason: "too_large" });
    expect(s.h.runner.requests).toHaveLength(0);
  });

  it("Given the assistant is paused, when text is submitted, then it is refused, but /status still works", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.pipeline.pause("test");
    expect(turn.submit(request("hello", "m1"))).toEqual({ accepted: false, reason: "paused" });
    expect(turn.state().status).toBe("paused");
    const command = turn.submit(request("/status", "m2"));
    expect(command).toMatchObject({ accepted: true, queuePosition: 0 });
    await settle(s);
    expect(s.web.texts().join("\n").length).toBeGreaterThan(0);
    expect(s.h.runner.requests).toHaveLength(0);
  });

  it("Given a lone authenticator-looking code, when it is submitted, then it never reaches the model", async () => {
    const s = setup({});
    const turn = webTurnOf(s);
    const result = turn.submit(request("123456", "m1"));
    await settle(s);
    expect(result).toMatchObject({ accepted: true });
    expect(s.h.runner.requests).toHaveLength(0);
  });

  it("Given the queue is full, when text is submitted, then it is refused as rate_limited", async () => {
    const s = setup({ config: { trigger: { maxQueue: 1 } } });
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    expect(turn.submit(request("one", "m1"))).toMatchObject({ accepted: true });
    await settle(s);
    expect(turn.submit(request("two", "m2"))).toMatchObject({ accepted: true, queuePosition: 1 });
    await flush();
    expect(turn.submit(request("three", "m3"))).toEqual({ accepted: false, reason: "rate_limited" });
  });

  it("Given the subject on screen, when the owner submits, then the turn prompt carries it (AC-C-25)", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.enqueue({ text: "ok" });
    turn.submit(request("what is this about", "m1", { subjectId: "subject-77" }));
    await settle(s);
    expect(s.h.runner.requests[0]?.prompt).toContain("subject-77");
  });
});

describe("a WhatsApp turn and a chat turn share one queue (AC-C-04, 05, 06)", () => {
  it("Given a WhatsApp turn running, when the owner submits in the chat, then the position is 1 and the state is queued", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    await s.h.send(candidate({ text: "from the phone", timestamp: s.h.clock.now() - 1000 }, s.h.clock.now()));
    await s.h.drain();
    expect(s.h.runner.inFlight).toBe(1);

    const result = turn.submit(request("from the chat", "m1"));
    expect(result).toMatchObject({ accepted: true, queuePosition: 1 });
    await flush();
    expect(s.web.ofKind("queued")[0]).toMatchObject({ position: 1 });
    expect(turn.state()).toMatchObject({ status: "queued", queuePosition: 1 });

    s.h.runner.finish({ text: "phone answer" });
    await s.h.drain();
    s.h.runner.finish({ text: "chat answer" });
    await s.h.drain();
    expect(s.h.reply.texts()).toEqual(["phone answer"]);
    expect(s.web.texts()).toEqual(["chat answer"]);
  });
});

describe("cancel (AC-C-21)", () => {
  it("Given a chat turn running, when the owner cancels, then it ends as cancelled and the state is ready", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    turn.submit(request("long job", "m1"));
    await settle(s);
    expect(turn.state().status).toBe("working");

    expect(turn.cancel()).toEqual({ cancelled: true });
    await settle(s);
    expect(s.web.ofKind("failed")[0]).toMatchObject({ reason: "cancelled" });
    expect(turn.state().status).toBe("ready");
    expect(turn.cancel()).toEqual({ cancelled: false });
  });
});

describe("cancel of the chat does not touch the WhatsApp turn", () => {
  it("Given a WhatsApp turn running and a chat turn waiting, when the owner stops the chat turn, then the WhatsApp turn goes on", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    await s.h.send(candidate({ text: "from the phone", timestamp: s.h.clock.now() - 1000 }, s.h.clock.now()));
    await s.h.drain();
    expect(s.h.runner.inFlight).toBe(1);
    turn.submit(request("from the chat", "m1"));
    await flush();

    expect(turn.cancel()).toEqual({ cancelled: true });
    await flush();

    expect(s.web.ofKind("failed")[0]).toMatchObject({ reason: "cancelled" });
    expect(s.h.runner.inFlight).toBe(1);
    s.h.runner.finish({ text: "phone answer" });
    await s.h.drain();
    expect(s.h.reply.texts()).toEqual(["phone answer"]);
    expect(s.web.texts()).toEqual([]);
  });

  it("Given a chat turn running, when /cancel is typed on WhatsApp, then everything is cancelled as before", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    turn.submit(request("long job", "m1"));
    await settle(s);
    expect(turn.state().status).toBe("working");

    await s.h.pipeline.cancelFromOwner();
    await settle(s);

    expect(s.web.ofKind("failed")[0]).toMatchObject({ reason: "cancelled" });
  });

  it("Given a chat turn waiting behind a WhatsApp turn, when /cancel is typed in the chat, then only the chat turn is cancelled", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.hold = true;
    await s.h.send(candidate({ text: "from the phone", timestamp: s.h.clock.now() - 1000 }, s.h.clock.now()));
    await s.h.drain();
    turn.submit(request("from the chat", "m1"));
    await flush();

    turn.submit(request("/cancel", "m2"));
    await flush();

    expect(s.web.ofKind("failed")[0]).toMatchObject({ reason: "cancelled" });
    expect(s.h.runner.inFlight).toBe(1);
  });
});

describe("commands, summary and new conversation", () => {
  it("lists the commands without yes and no, with descriptions", () => {
    const turn = webTurnOf(setup());
    const names = turn.commands().map((c) => c.name);
    expect(names).toContain("cancel");
    expect(names).toContain("new");
    expect(names).not.toContain("yes");
    expect(names).not.toContain("no");
    for (const command of turn.commands()) expect(command.description.length).toBeGreaterThan(0);
  });

  it("keeps a summary on the conversation row and clears it", () => {
    const s = setup();
    const turn = webTurnOf(s);
    expect(turn.summary()).toBeNull();
    const saved = turn.setSummary("We were planning the trip.");
    expect(saved).toMatchObject({ text: "We were planning the trip.", edited: true });
    expect(turn.summary()).toEqual(saved);
    expect(() => turn.setSummary("x".repeat(8001))).toThrow();
    turn.clearSummary();
    expect(turn.summary()).toBeNull();
  });

  it("starts a fresh session on the next turn after a new conversation", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    s.h.runner.enqueue({ text: "a", sessionId: "session-1" }, { text: "b", sessionId: "session-2" });
    turn.submit(request("one", "m1"));
    await settle(s);
    expect(turn.newConversation().rotatedAt).toBe(s.h.clock.now());
    turn.submit(request("two", "m2"));
    await settle(s);
    expect(s.h.runner.requests[1]?.sessionId).not.toBe("session-1");
  });
});

/** Holds a chat turn open and asks the approval service for a send, as the permission tool does. */
describe("approval by button (AC-C-17 to 20)", () => {
  it("Given a chat turn that asks to send, when the owner approves by button, then the call is allowed once and the card resolves via web", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    const { decision } = await askDuringTurn(s, turn);

    const card = s.web.items.find((item) => item.kind === "card");
    expect(card).toMatchObject({ card: { kind: "approval", state: "pending" } });
    expect(s.web.ofKind("approval")[0]).toMatchObject({ phase: "requested", state: "pending" });
    expect(s.sender.sent).toHaveLength(0);
    const pending = turn.state().pendingApprovals;
    expect(pending).toHaveLength(1);

    const approvalId = pending[0]?.approvalId as string;
    await expect(turn.decideApproval({ approvalId, decision: "approve" })).resolves.toEqual({
      state: "approved",
    });
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    await flush();
    expect(s.web.ofKind("approval").at(-1)).toMatchObject({
      phase: "resolved",
      state: "approved",
      via: "web",
    });
    expect(turn.state().pendingApprovals).toHaveLength(0);

    await expect(turn.decideApproval({ approvalId, decision: "reject" })).rejects.toMatchObject({
      details: { reason: "already_resolved" },
    });
    await expect(turn.decideApproval({ approvalId: "nope", decision: "approve" })).rejects.toMatchObject({
      details: { reason: "not_found" },
    });
  });

  it("Given no tab is open, when the approval is asked, then the same card with the same code also goes to WhatsApp and the first answer wins", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    turn.setPresence(0, s.h.clock.now());
    const { decision } = await askDuringTurn(s, turn);
    await flush();

    expect(s.web.items.some((item) => item.kind === "card")).toBe(true);
    expect(s.sender.sent).toHaveLength(1);
    expect(s.sender.sent[0]?.text).toContain("A7K2");

    const at = (s.sender.sent[0]?.timestamp ?? 0) + 1000;
    expect(s.service.matchReply({ text: "yes A7K2", messageId: "R1", timestamp: at })).toEqual({
      matched: true,
      outcome: "approved",
    });
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    await flush();
    expect(s.web.ofKind("approval").at(-1)).toMatchObject({
      phase: "resolved",
      state: "approved",
      via: "whatsapp",
    });
  });

  it("Given a turn that read third-party text, when it asks, then the card in the chat carries the warnings as data", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    s.h.runner.hold = true;
    turn.submit(request("send it", "m-ask"));
    await settle(s);
    const runId = s.h.runner.requests[0]?.runId as string;
    s.runs.start(runId, true);
    s.runs.see(runId, "tu-1", SEND, sendToAlice);
    void s.service.request({ runId, toolUseId: "tu-1", toolName: SEND, input: sendToAlice });
    await flush();

    const card = s.web.items.find((item) => item.kind === "card");
    expect(card).toMatchObject({
      card: { kind: "approval", state: "pending", thirdPartyContext: true, strictRoute: true },
    });
    expect(card).not.toMatchObject({ card: { delegatedSession: true } });
    expect(s.web.ofKind("approval")[0]).toMatchObject({ thirdPartyContext: true, strictRoute: true });
    expect(turn.state().pendingApprovals[0]).toMatchObject({ thirdPartyContext: true, strictRoute: true });
    expect(turn.state().pendingApprovals[0]).not.toHaveProperty("delegatedSession");
  });

  it("Given a plain request, when it asks, then the pending approval carries no warning", async () => {
    const s = setup();
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    await askDuringTurn(s, turn);

    const [pending] = turn.state().pendingApprovals;
    expect(pending).toBeDefined();
    for (const key of ["thirdPartyContext", "delegatedSession", "strictRoute"]) {
      expect(pending).not.toHaveProperty(key);
    }
  });

  it("Given a tab is open, when nobody answers for approvalFallbackSec, then the card goes to WhatsApp", async () => {
    const s = setup({ fallbackSec: 60 });
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    await askDuringTurn(s, turn);
    expect(s.sender.sent).toHaveLength(0);
    // The tab keeps reporting, so only the timer sends it.
    for (let i = 0; i < 5; i++) {
      s.h.clock.advance(10_000);
      turn.setPresence(1, s.h.clock.now());
    }
    expect(s.sender.sent).toHaveLength(0);
    s.h.clock.advance(10_001);
    await flush();
    expect(s.sender.sent).toHaveLength(1);
  });

  it("Given approvalFallbackSec is null and a tab keeps reporting, when time passes, then it never goes to WhatsApp", async () => {
    const s = setup({ fallbackSec: null });
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    await askDuringTurn(s, turn);
    for (let i = 0; i < 40; i++) {
      s.h.clock.advance(15_000);
      turn.setPresence(1, s.h.clock.now());
    }
    expect(s.sender.sent).toHaveLength(0);
  });

  it("Given a tab was open, when it stops reporting for 90 s, then the card goes to WhatsApp", async () => {
    const s = setup({ fallbackSec: null });
    const turn = webTurnOf(s);
    turn.setPresence(1, s.h.clock.now());
    await askDuringTurn(s, turn);
    s.h.clock.advance(120_000);
    await flush();
    expect(s.sender.sent).toHaveLength(1);
  });

  it("Given a tab is open, when it reports zero tabs, then the card goes to WhatsApp at once", async () => {
    const s = setup({ fallbackSec: null });
    const turn = webTurnOf(s);
    turn.setPresence(2, s.h.clock.now());
    await askDuringTurn(s, turn);
    expect(s.sender.sent).toHaveLength(0);
    turn.setPresence(0, s.h.clock.now());
    await flush();
    expect(s.sender.sent).toHaveLength(1);
  });

  it("Given the chat adapter is removed with an approval waiting, then the card goes to WhatsApp", async () => {
    const s = setup({ fallbackSec: null });
    const turn = new WebTurn(depsOf(s, null));
    const unregister = turn.registerChannel(s.web);
    turn.setPresence(1, s.h.clock.now());
    await askDuringTurn(s, turn);
    expect(s.sender.sent).toHaveLength(0);
    unregister();
    await flush();
    expect(s.sender.sent).toHaveLength(1);
  });
});

describe("authenticator gate (AC-C-18)", () => {
  function gateSetup() {
    const s = setup();
    const keychain = new FakeSeedKeychain(SEED);
    const gate = new TotpGate({ keychain, store: new MemoryTotpStateStore(), clock: () => s.h.clock.now() });
    gate.markEnrolled(s.h.clock.now(), 0);
    const dispatched: CodeIntakeEvent[] = [];
    const logged: string[] = [];
    let turn!: WebTurn;
    const webGate = new WebGate({
      gate,
      maxAttempts: MAX_FAILED_ATTEMPTS,
      clock: s.h.clock,
      runningTurn: () => s.h.pipeline.webQueue().running,
      reasonOf: (id) => (id.startsWith("gate.") ? "settings_change" : "grant"),
      dispatch: (event) => {
        dispatched.push(event);
        logged.push(JSON.stringify(event));
      },
      onEvent: (event) => turn.enqueueGateCard(event),
    });
    turn = new WebTurn(depsOf(s, webGate));
    turn.registerChannel(s.web);
    const codeAt = (delta = 0) => hotp(SEED, counterAt(s.h.clock.now()) + delta);
    return { s, gate, turn, dispatched, logged, codeAt };
  }

  async function openDuringTurn(g: ReturnType<typeof gateSetup>, id = "gate.settings:abc"): Promise<void> {
    g.s.h.runner.hold = true;
    g.turn.submit(request("change a setting", "m-gate"));
    await settle(g.s);
    g.gate.openRequest({ id, validUntil: g.s.h.clock.now() + 600_000 });
    await flush();
  }

  it("Given a code request opened during a chat turn, then the chat gets a gate card and the state shows it", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    expect(g.s.web.items.find((item) => item.kind === "card")).toMatchObject({
      card: { kind: "gate", gateId: "gate.settings:abc", reason: "settings_change", attemptsLeft: 5 },
    });
    expect(g.s.web.ofKind("gate")[0]).toMatchObject({ phase: "requested", state: "pending" });
    expect(g.turn.state().pendingGate).toMatchObject({ gateId: "gate.settings:abc", attemptsLeft: 5 });
  });

  it("Given a request opened outside any chat turn, then the chat shows nothing", async () => {
    const g = gateSetup();
    g.gate.openRequest({ id: "gate.settings:other", validUntil: g.s.h.clock.now() + 600_000 });
    await flush();
    expect(g.s.web.items).toHaveLength(0);
    expect(g.turn.state().pendingGate).toBeNull();
  });

  it("Given a wrong code, then it is gate_denied with the attempts left; the right code is accepted and the card resolves", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    await expect(
      g.turn.submitGateCode({ gateId: "gate.settings:abc", code: "000000" }),
    ).rejects.toMatchObject({
      details: { reason: "gate_denied", attemptsLeft: 4 },
    });
    expect(g.turn.state().pendingGate?.attemptsLeft).toBe(4);
    const code = g.codeAt();
    await expect(g.turn.submitGateCode({ gateId: "gate.settings:abc", code })).resolves.toMatchObject({
      result: "accepted",
    });
    await flush();
    expect(g.s.web.ofKind("gate").at(-1)).toMatchObject({ phase: "resolved", state: "accepted" });
    expect(g.turn.state().pendingGate).toBeNull();
    expect(g.dispatched.map((e) => e.outcome)).toEqual(["wrong", "accepted"]);
    expect(g.dispatched.every((e) => e.chatJid === "web")).toBe(true);
  });

  it("Given five wrong codes, then the fifth is gate_locked and the card is rejected", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    for (let i = 0; i < 4; i++) {
      await expect(
        g.turn.submitGateCode({ gateId: "gate.settings:abc", code: "000000" }),
      ).rejects.toMatchObject({
        details: { reason: "gate_denied" },
      });
    }
    await expect(
      g.turn.submitGateCode({ gateId: "gate.settings:abc", code: "000000" }),
    ).rejects.toMatchObject({
      details: { reason: "gate_locked", attemptsLeft: 0 },
    });
    // The owner module cancels the request when the gate locks (here the test plays that part).
    g.gate.cancelRequest("gate.settings:abc");
    await flush();
    expect(g.s.web.ofKind("gate").at(-1)).toMatchObject({ phase: "resolved", state: "rejected" });
  });

  it("Given an unknown gate id, then it is not_found", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    await expect(
      g.turn.submitGateCode({ gateId: "gate.settings:nope", code: "000000" }),
    ).rejects.toMatchObject({
      details: { reason: "not_found" },
    });
  });

  it("Given a request left to expire, then the card resolves as expired", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    g.s.h.clock.advance(600_001);
    await flush();
    expect(g.s.web.ofKind("gate").at(-1)).toMatchObject({ phase: "resolved", state: "expired" });
  });

  it("the code never appears in the events, the errors, the database, the prompt or what was dispatched", async () => {
    const g = gateSetup();
    await openDuringTurn(g);
    const wrong = "987654";
    const right = g.codeAt();
    const errors: string[] = [];
    for (const code of [wrong, right]) {
      try {
        await g.turn.submitGateCode({ gateId: "gate.settings:abc", code });
      } catch (error) {
        errors.push(
          JSON.stringify({
            message: (error as Error).message,
            details: (error as { details?: unknown }).details,
          }),
        );
      }
    }
    g.s.h.runner.finish({ text: "done" });
    await settle(g.s);
    const dump = JSON.stringify([
      g.s.web.events,
      g.s.web.items,
      errors,
      g.logged,
      g.s.h.runner.requests.map((r) => r.prompt),
      databaseRows(g.s.h.store.db),
    ]);
    expect(dump).not.toContain(wrong);
    expect(dump).not.toContain(right);
  });
});

/** Every row of every table, so a search for a value covers the whole database. */
function databaseRows(db: { prepare(sql: string): { all(...p: unknown[]): unknown[] } }): unknown[] {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  return tables.map((table) => db.prepare(`SELECT * FROM "${table.name}"`).all());
}

describe("the trigger of a panel chat turn", () => {
  const triggerOf = (s: ReturnType<typeof setup>) => s.h.store.runs.list(1)[0]?.triggerKind;

  it("Given the owner typed plain text, When the turn runs, Then the run is web_owner (the owner's own speech)", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" });
    webTurnOf(s).submit(request("tell the session to keep going", "m1"));
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
  });

  it("Given the owner quoted a clean assistant answer or his own message, When the turn runs, Then it is still web_owner", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" }, { text: "ok" });
    const turn = webTurnOf(s);
    const quote = (role: "owner" | "assistant", tainted: boolean) => ({
      messageId: "q1",
      role,
      text: "earlier",
      tainted,
      files: [],
    });
    turn.submit(request("this one", "m1", { quotes: [quote("assistant", false)] }));
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
    turn.submit(request("and this", "m2", { quotes: [quote("owner", false)] }));
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
  });

  it("Given the owner quoted an answer that read third-party text, When the turn runs, Then the typed words are the owner's and the run is tainted", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" });
    webTurnOf(s).submit(
      request("send that", "m1", {
        quotes: [{ messageId: "q1", role: "assistant", text: "page text", tainted: true, files: [] }],
      }),
    );
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
    expect(s.h.store.runs.list(1)[0]?.tainted).toBe(true);
  });

  it("Given the owner adjusts an open request that came from third-party text, When the turn runs, Then the prompt carries the block, the run is bound to the key while it runs and is tainted", async () => {
    const s = setup();
    s.h.runner.hold = true;
    webTurnOf(s).submit(
      request("change the greeting", "m1", {
        ownerRequest: { key: "approval:a1", detail: ownerRequestDetail({ tainted: true }) },
      }),
    );
    await settle(s);

    const run = s.h.runner.requests[0];
    expect(run?.prompt).toContain('<daemon_request key="approval:a1">');
    expect(run?.prompt).toContain("  | Hello team");
    expect(s.h.pipeline.ownerRequestKeysOfRun(run?.runId as string)).toEqual(["approval:a1"]);
    s.h.runner.finish();
    await settle(s);
    expect(s.h.store.runs.list(1)[0]?.tainted).toBe(true);
    expect(triggerOf(s)).toBe("web_owner");
  });

  it("Given the run ended, When its keys are read, Then none is bound any more, and a run of another turn never had one", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" }, { text: "ok" });
    const turn = webTurnOf(s);
    turn.submit(
      request("adjust", "m1", {
        ownerRequest: { key: "approval:a1", detail: ownerRequestDetail() },
      }),
    );
    await settle(s);
    turn.submit(request("another thing", "m2"));
    await settle(s);

    const [first, second] = s.h.runner.requests;
    expect(s.h.pipeline.ownerRequestKeysOfRun(first?.runId as string)).toEqual([]);
    expect(s.h.pipeline.ownerRequestKeysOfRun(second?.runId as string)).toEqual([]);
    expect(second?.prompt).not.toContain("<daemon_request");
    expect(s.h.store.runs.list(2).every((run) => !run.tainted)).toBe(true);
  });

  it("Given the owner quoted several messages and one is an answer that read third-party text, When the turn runs, Then the typed words are the owner's and the run is tainted", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" });
    const quote = (messageId: string, role: "owner" | "assistant", tainted: boolean) => ({
      messageId,
      role,
      text: `from ${messageId}`,
      tainted,
      files: [],
    });
    webTurnOf(s).submit(
      request("send those", "m1", {
        quotes: [
          quote("q1", "owner", false),
          quote("q2", "assistant", true),
          quote("q3", "assistant", false),
        ],
      }),
    );
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
    expect(s.h.store.runs.list(1)[0]?.tainted).toBe(true);
    expect(s.h.runner.requests.at(-1)?.prompt).toContain("<quoted_messages>");
  });

  it("Given the owner pointed at a pending item (its dossier holds third-party text), When the turn runs, Then the typed words are the owner's and the run is tainted", async () => {
    const s = setup();
    s.h.runner.enqueue({ text: "ok" });
    webTurnOf(s).submit(
      request("do this one", "m1", {
        pendingRefs: [{ eventId: "evt_1", title: "Call the supplier", titleVerified: true }],
      }),
    );
    await settle(s);
    expect(triggerOf(s)).toBe("web_owner");
    expect(s.h.store.runs.list(1)[0]?.tainted).toBe(true);
  });
});

// ---- helpers -----------------------------------------------------------------------------------
