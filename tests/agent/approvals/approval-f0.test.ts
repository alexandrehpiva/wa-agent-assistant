/**
 * 60-minute deadline, orphaned request, closing of the caller's connection, late reply, failure classes with
 * audit and content-free logs, and the startup sweep.
 */
import { describe, expect, it } from "vitest";
import {
  APPROVAL_AUDIT_OUTCOME,
  APPROVAL_END,
  APPROVAL_END_TEXT,
  type ApprovalAuditKind,
  createApprovalsModule,
  createLateReplyNotifier,
  DEFAULT_LATE_REPLY_GRACE_MS,
  DEFAULT_TTL_MS,
  handlePermissionRequest,
  humanElapsed,
  type LateReplyInfo,
  PERM_FAILURE,
  PERM_FAILURE_TEXT,
  placeholderNoticeTexts,
  RUN_ENDED_REASON,
  sweepPendingAtBoot,
  truncateAtWord,
} from "../../../src/agent/approvals/index.js";
import type { ApprovalDecision, ApprovalRecord } from "../../../src/core/agent-ports.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { FakeSelfSender } from "../../helpers/fake-self-sender.js";
import { askFor, flush, type Harness, MemoryApprovalStore, makeHarness, SELF_JID } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "CANARY-TEXT see you at 9" };
const MIN = 60_000;

type LogLine = { level: string; obj: Record<string, unknown> };
function makeLogger() {
  const lines: LogLine[] = [];
  return {
    lines,
    logger: {
      info: (obj: object) => lines.push({ level: "info", obj: obj as Record<string, unknown> }),
      warn: (obj: object) => lines.push({ level: "warn", obj: obj as Record<string, unknown> }),
    },
  };
}
function makeNotices() {
  const notices: LateReplyInfo[] = [];
  return { notices, lateReply: { notify: (info: LateReplyInfo) => notices.push(info) } };
}
function lateReplyAt(h: Harness, text: string, id = "R1") {
  return h.service.matchReply({ text, messageId: id, timestamp: h.clock.now() + 1000 });
}
function ask(h: Harness, signal?: AbortSignal) {
  h.runs.see("run-1", "tu-1", SEND, sendToAlice);
  return h.service.request(
    { runId: "run-1", toolUseId: "tu-1", toolName: SEND, input: sendToAlice },
    signal ? { signal } : {},
  );
}
const statusOf = (h: Harness) => [...h.store.rows.values()][0]?.record.status;

describe("approval TTL", () => {
  it("Given the default options, When asking, Then the window is 60 minutes and the text says so", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    expect(DEFAULT_TTL_MS).toBe(60 * MIN);
    expect(h.sender.sent[0]?.text).toContain("Expires in 60 min");
    h.clock.advance(59 * MIN);
    expect(h.service.listPending()).toHaveLength(1);
    h.clock.advance(2 * MIN);
    await expect(decision).resolves.toEqual({ behavior: "deny", message: APPROVAL_END_TEXT.expired });
    expect(statusOf(h)).toBe("expired");
  });

  it("Given the owner answers 400 s after the request, When the run is alive, Then the tool is allowed", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.clock.advance(400_000);
    const match = h.service.matchReply({
      text: "yes A7K2",
      messageId: "R1",
      timestamp: h.clock.now(),
    });
    expect(match).toEqual({ matched: true, outcome: "approved" });
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
  });
});

describe("caller close and orphaned approvals", () => {
  it("Given the caller connection closes with the run alive, Then the entry is cancelled_by_caller with an audit row and a log line", async () => {
    const { lines, logger } = makeLogger();
    const h = makeHarness({ logger });
    const ac = new AbortController();
    const decision = ask(h, ac.signal);
    await flush();
    ac.abort();
    await expect(decision).resolves.toEqual({
      behavior: "deny",
      message: APPROVAL_END_TEXT.cancelled_by_caller,
    });
    expect(statusOf(h)).toBe("cancelled");
    expect(h.audit.map((e) => e.kind)).toContain("cancelled_by_caller");
    expect(h.audit.map((e) => e.kind)).not.toContain("cancelled");
    expect(lines.some((l) => l.obj.event === "approval_cancelled_by_caller")).toBe(true);
    expect(h.service.listPending()).toHaveLength(0);
  });

  it("Given the connection closes after the run died, Then the entry is orphaned, not cancelled, and a late yes does not run anything", async () => {
    const { notices, lateReply } = makeNotices();
    const h = makeHarness({ lateReply });
    const ac = new AbortController();
    const decision = ask(h, ac.signal);
    await flush();
    h.runs.end("run-1");
    ac.abort();
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(statusOf(h)).toBe("orphaned");
    expect(h.audit.some((e) => e.kind === "orphaned" && e.detail === APPROVAL_END.runEnded)).toBe(true);

    h.clock.advance(5 * MIN);
    expect(lateReplyAt(h, "yes A7K2")).toEqual({ matched: true, outcome: "expired" });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ verb: "yes", end: "orphaned", elapsedMs: 5 * MIN });
    expect(h.audit.map((e) => e.kind)).not.toContain("approved");
  });

  it("Given an already aborted signal, When asking, Then the request ends at once as cancelled_by_caller", async () => {
    const h = makeHarness();
    const ac = new AbortController();
    ac.abort();
    await expect(ask(h, ac.signal)).resolves.toMatchObject({ behavior: "deny" });
    expect(h.audit.map((e) => e.kind)).toContain("cancelled_by_caller");
  });

  it("Given a decided approval, When the connection closes later, Then nothing changes", async () => {
    const h = makeHarness();
    const ac = new AbortController();
    const decision = ask(h, ac.signal);
    await flush();
    h.service.matchReply({ text: "yes A7K2", messageId: "R1", timestamp: h.clock.now() + 1000 });
    await decision;
    ac.abort();
    expect(statusOf(h)).toBe("approved");
    expect(h.audit.map((e) => e.kind)).not.toContain("cancelled_by_caller");
  });

  it("Given the run ends by itself, When the pipeline cancels the run, Then the approval is orphaned and the TTL later expires it", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.service.cancelRun("run-1", RUN_ENDED_REASON);
    await expect(decision).resolves.toEqual({ behavior: "deny", message: APPROVAL_END_TEXT.run_ended });
    expect(statusOf(h)).toBe("orphaned");
    h.clock.advance(61 * MIN);
    expect(statusOf(h)).toBe("expired");
  });

  it("Given the owner cancels the run, When cancelling, Then the approval is cancelled, not orphaned", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.service.cancelRun("run-1", "cancelled");
    await expect(decision).resolves.toEqual({ behavior: "deny", message: APPROVAL_END_TEXT.cancelled });
    expect(statusOf(h)).toBe("cancelled");
  });

  it("Given a run with a pending approval, Then hasPending is true until it ends", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    expect(h.service.hasPending("run-1")).toBe(true);
    expect(h.service.hasPending("other")).toBe(false);
    h.service.cancelRun("run-1", "cancelled");
    expect(h.service.hasPending("run-1")).toBe(false);
  });
});

describe("late yes", () => {
  it("Given an expired approval, When the owner says yes, Then it is not ordinary text, not a wrong code, and the notice goes through the port", async () => {
    const { notices, lateReply } = makeNotices();
    const h = makeHarness({ ttlMs: 10 * MIN, lateReply });
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.clock.advance(11 * MIN);
    await decision;
    for (let i = 0; i < 12; i++) {
      expect(lateReplyAt(h, "yes A7K2", `R${i}`)).toEqual({ matched: true, outcome: "expired" });
    }
    expect(h.paused).toEqual([]);
    expect(h.audit.map((e) => e.kind)).not.toContain("wrong_code");
    expect(notices).toHaveLength(12);
    expect(notices[0]).toMatchObject({ verb: "yes", end: "expired" });
    expect(notices[0]?.summary).toContain("see you at 9");
  });

  it("Given a cancelled approval, When the owner says no, Then the notice carries verb no", async () => {
    const { notices, lateReply } = makeNotices();
    const h = makeHarness({ lateReply });
    askFor(h, SEND, sendToAlice);
    await flush();
    h.service.cancelRun("run-1", "cancelled");
    expect(lateReplyAt(h, "no A7K2")).toEqual({ matched: true, outcome: "expired" });
    expect(notices[0]).toMatchObject({ verb: "no", end: "cancelled" });
  });

  it("Given a pending approval whose run died, When the owner says yes, Then it is orphaned, the outcome is wrong_run and nothing runs", async () => {
    const { notices, lateReply } = makeNotices();
    const h = makeHarness({ lateReply });
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.runs.end("run-1");
    expect(lateReplyAt(h, "yes A7K2")).toEqual({ matched: true, outcome: "wrong_run" });
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(statusOf(h)).toBe("orphaned");
    expect(notices[0]).toMatchObject({ end: "run_ended" });
  });

  it("Given the grace window passed, When the owner says yes, Then it is ignored as unknown (ordinary text with no pending approval)", async () => {
    const { notices, lateReply } = makeNotices();
    const h = makeHarness({ ttlMs: 10 * MIN, lateReply });
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.clock.advance(11 * MIN);
    await decision;
    expect(DEFAULT_LATE_REPLY_GRACE_MS).toBe(30 * MIN);
    h.clock.advance(31 * MIN);
    expect(lateReplyAt(h, "yes A7K2")).toEqual({ matched: false });
    expect(notices).toHaveLength(0);
  });

  it("Given a custom grace of 1 minute, When the owner says yes after 2 minutes, Then it is ignored", async () => {
    const { lateReply } = makeNotices();
    const h = makeHarness({ ttlMs: MIN, lateReplyGraceMs: MIN, lateReply });
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.clock.advance(MIN + 1);
    await decision;
    h.clock.advance(2 * MIN);
    expect(lateReplyAt(h, "yes A7K2")).toEqual({ matched: false });
  });

  it("Given the late-reply notifier on a sender, When notified, Then one message goes out in plain voice with the elapsed time and no banned words", async () => {
    const sender = new FakeSelfSender();
    createLateReplyNotifier({ sender }).notify({
      verb: "yes",
      end: "expired",
      elapsedMs: 2 * 60 * MIN,
      summary: "Send a text to Alice",
    });
    await flush();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.purpose).toBe("notice");
    const text = sender.sent[0]?.text ?? "";
    expect(text).toContain("about 2 hours ago");
    expect(text).toContain("Send a text to Alice");
    expect(text).not.toMatch(/expired|approval|token|request #/i);
  });

  it("Given a failing sender, When notified, Then onError runs and nothing throws", async () => {
    const sender = new FakeSelfSender();
    sender.failNextWith = new Error("offline");
    let errors = 0;
    createLateReplyNotifier({ sender, onError: () => (errors += 1) }).notify({
      verb: "yes",
      end: "expired",
      elapsedMs: MIN,
      summary: "",
    });
    await flush();
    expect(errors).toBe(1);
  });

  it("Given elapsed times, Then humanElapsed and truncateAtWord read like a person and never cut a word", () => {
    expect(humanElapsed(40 * MIN)).toBe("about 40 minutes ago");
    expect(humanElapsed(58 * MIN)).toBe("almost an hour ago");
    expect(humanElapsed(3 * 60 * MIN)).toBe("about 3 hours ago");
    expect(humanElapsed(30 * 60 * MIN)).toBe("yesterday");
    const cut = truncateAtWord("a fairly long sentence that goes past the character limit", 20);
    expect(cut).toBe("a fairly long...");
    expect(placeholderNoticeTexts.lateReply({ verb: "no", end: "expired", elapsedMs: 0, summary: "x" })).toBe(
      "Alright, I dropped it.",
    );
  });
});

describe("failure classes, audit rows and logs", () => {
  it("Given a send failure, Then the model gets its own text, one send_failed audit row and one log line", async () => {
    const { lines, logger } = makeLogger();
    const h = makeHarness({ logger });
    h.sender.failNextWith = new Error("offline");
    const decision = askFor(h, SEND, sendToAlice);
    await expect(decision).resolves.toEqual({ behavior: "deny", message: APPROVAL_END_TEXT.send_failed });
    expect(h.audit.filter((e) => e.kind === "send_failed")).toHaveLength(1);
    expect(lines.some((l) => l.obj.event === "approval_send_failed" && l.level === "warn")).toBe(true);
  });

  it("Given every approval end class, Then the texts are distinct and never claim the action was or was not done", () => {
    const texts = Object.values(APPROVAL_END_TEXT);
    expect(new Set(texts).size).toBe(texts.length);
    for (const text of texts) {
      expect(text).not.toMatch(/\b(was|were|been|is) (not )?(done|sent|executed|performed|delivered)/i);
      expect(text).not.toMatch(/not approved|did not (run|reach|happen)|nothing was/i);
    }
  });

  it("Given the approval lifecycle, Then logs and audit rows hold no tool input, summary text or code (canary)", async () => {
    const { lines, logger } = makeLogger();
    const { lateReply } = makeNotices();
    const h = makeHarness({ logger, lateReply });
    const ac = new AbortController();
    const first = ask(h, ac.signal);
    await flush();
    h.runs.end("run-1");
    ac.abort();
    await first;
    lateReplyAt(h, "yes A7K2");
    h.service.recordPermFailure(PERM_FAILURE.hookFailed, { runId: "run-1", toolName: SEND });
    const blob = JSON.stringify({ lines, audit: h.audit });
    expect(blob).not.toContain("CANARY");
    expect(blob).not.toContain("see you at 9");
    expect(blob).not.toContain("A7K2");
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });

  it("Given a permission failure, Then recordPermFailure writes one audit row with the class only and one warn line", () => {
    const { lines, logger } = makeLogger();
    const h = makeHarness({ logger });
    h.service.recordPermFailure(PERM_FAILURE.payloadInvalid, { runId: "run-1" });
    expect(h.audit).toMatchObject([{ kind: "perm_failure", detail: "payload_invalid", runId: "run-1" }]);
    expect(lines).toEqual([
      { level: "warn", obj: { event: "approval_perm_failure", class: "payload_invalid", runId: "run-1" } },
    ]);
  });

  it("Given the audit outcome table, Then every kind has a decision and each new F0 kind is persisted", () => {
    const persisted: ApprovalAuditKind[] = [
      "cancelled_by_caller",
      "orphaned",
      "daemon_restarted",
      "late_reply",
      "perm_failure",
    ];
    for (const kind of persisted) expect(APPROVAL_AUDIT_OUTCOME[kind]).toBeDefined();
    expect(APPROVAL_AUDIT_OUTCOME.auto_allowed).toBeUndefined();
  });
});

describe("permission route and classes seen by the daemon", () => {
  const payload = { tool_name: SEND, input: sendToAlice, tool_use_id: "tu-1" };

  it("Given a route call whose connection closes, Then the pending entry becomes cancelled_by_caller", async () => {
    const h = makeHarness();
    h.runs.see("run-1", "tu-1", SEND, sendToAlice);
    const route = createApprovalsModule(() => h.service).rpcRoutes.agentRequestPermission;
    const ac = new AbortController();
    const pending = route?.call(payload, { actor: "assistant", runId: "run-1", signal: ac.signal });
    await flush();
    expect(h.service.listPending()).toHaveLength(1);
    ac.abort();
    await expect(pending).resolves.toEqual({
      behavior: "deny",
      message: APPROVAL_END_TEXT.cancelled_by_caller,
    });
    expect(h.audit.map((e) => e.kind)).toContain("cancelled_by_caller");
  });

  const stub = (request: () => Promise<ApprovalDecision>) => {
    const failures: string[] = [];
    return {
      failures,
      service: {
        request,
        matchReply: () => ({ matched: false as const }),
        cancelRun: () => undefined,
        listPending: () => [] as ApprovalRecord[],
        recordPermFailure: (cls: string) => failures.push(cls),
      },
    };
  };

  it("Given a malformed payload, Then it denies with the payload_invalid text and records the class", async () => {
    const { service, failures } = stub(async () => ({ behavior: "allow", updatedInput: {} }));
    const seen: string[] = [];
    const res = await handlePermissionRequest(
      service,
      "run-1",
      { nope: true },
      {
        onFailure: (f) => seen.push(f.failure),
      },
    );
    expect(res).toEqual({ behavior: "deny", message: PERM_FAILURE_TEXT.payload_invalid });
    expect(failures).toEqual(["payload_invalid"]);
    expect(seen).toEqual(["payload_invalid"]);
  });

  it("Given a failing beforeRequest hook, Then the class is hook_failed; a failing service gives other; no run gives token_revoked", async () => {
    const hook = stub(async () => ({ behavior: "allow", updatedInput: {} }));
    expect(
      await handlePermissionRequest(hook.service, "run-1", payload, {
        beforeRequest: async () => {
          throw new Error("x");
        },
      }),
    ).toEqual({ behavior: "deny", message: PERM_FAILURE_TEXT.hook_failed });

    const broken = stub(async () => {
      throw new Error("boom CANARY-TEXT");
    });
    const other = await handlePermissionRequest(broken.service, "run-1", payload);
    expect(other).toEqual({ behavior: "deny", message: PERM_FAILURE_TEXT.other });
    expect(JSON.stringify(other)).not.toContain("CANARY");

    expect(await handlePermissionRequest(hook.service, null, payload)).toEqual({
      behavior: "deny",
      message: PERM_FAILURE_TEXT.token_revoked,
    });
    expect(hook.failures).toEqual(["hook_failed", "token_revoked"]);
    expect(broken.failures).toEqual(["other"]);
  });
});

describe("restart sweep", () => {
  function pendingRow(id: string, expiresAt: number, createdAt: number): ApprovalRecord {
    return {
      id,
      runId: `run-${id}`,
      toolUseId: `tu-${id}`,
      toolName: SEND,
      inputHash: "h",
      tier: "T2",
      summary: "CANARY-SUMMARY",
      status: "pending",
      createdAt,
      expiresAt,
      decidedAt: null,
      requestMessageId: null,
      decidedByMessageId: null,
    };
  }
  function setup() {
    const clock = new FakeClock();
    const store = new MemoryApprovalStore();
    const sender = new FakeSelfSender();
    sender.jid = SELF_JID;
    const audit: { kind: string; detail?: string }[] = [];
    const { lines, logger } = makeLogger();
    const now = clock.now();
    return { clock, store, sender, audit, lines, logger, now };
  }

  it("Given two pending rows after a restart, Then both become orphaned with one daemon_restarted row each and the owner gets ONE notice", async () => {
    const s = setup();
    s.store.approvals.insert(pendingRow("a", s.now + 30 * MIN, s.now - 5 * MIN), "x");
    s.store.approvals.insert(pendingRow("b", s.now + 10 * MIN, s.now - 5 * MIN), "y");
    const result = await sweepPendingAtBoot({
      store: s.store,
      sender: s.sender,
      clock: s.clock,
      audit: (e) => s.audit.push(e),
      logger: s.logger,
    });
    expect(result).toEqual({ swept: 2, orphaned: 2, expired: 0, noticeSent: true });
    expect([...s.store.rows.values()].map((r) => r.record.status)).toEqual(["orphaned", "orphaned"]);
    expect(s.audit.filter((e) => e.kind === "daemon_restarted")).toHaveLength(2);
    expect(s.sender.sent).toHaveLength(1);
    expect(s.sender.sent[0]?.purpose).toBe("notice");
    expect(s.sender.sent[0]?.text).toContain("2");
    expect(JSON.stringify({ lines: s.lines, audit: s.audit })).not.toContain("CANARY");
    expect(s.lines.filter((l) => l.obj.event === "approval_daemon_restarted")).toHaveLength(2);
  });

  it("Given a row past its TTL, Then it becomes expired; with no pending rows no notice is sent", async () => {
    const s = setup();
    s.store.approvals.insert(pendingRow("a", s.now - MIN, s.now - 70 * MIN), "x");
    const first = await sweepPendingAtBoot({ store: s.store, sender: s.sender, clock: s.clock });
    expect(first).toMatchObject({ swept: 1, expired: 1, orphaned: 0 });
    expect([...s.store.rows.values()][0]?.record.status).toBe("expired");
    s.sender.sent.length = 0;
    const second = await sweepPendingAtBoot({ store: s.store, sender: s.sender, clock: s.clock });
    expect(second).toEqual({ swept: 0, orphaned: 0, expired: 0, noticeSent: false });
    expect(s.sender.sent).toHaveLength(0);
  });

  it("Given the notice cannot be sent, Then a send_failed row and a warn line are written", async () => {
    const s = setup();
    s.store.approvals.insert(pendingRow("a", s.now + 30 * MIN, s.now - MIN), "x");
    s.sender.failNextWith = new Error("offline");
    const result = await sweepPendingAtBoot({
      store: s.store,
      sender: s.sender,
      clock: s.clock,
      audit: (e) => s.audit.push(e),
      logger: s.logger,
    });
    expect(result.noticeSent).toBe(false);
    expect(s.audit.map((e) => e.kind)).toContain("send_failed");
    expect(s.lines.some((l) => l.level === "warn")).toBe(true);
  });
});
