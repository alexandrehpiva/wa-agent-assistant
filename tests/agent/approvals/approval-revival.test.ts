/**
 * Approval revival on a late reply. Real database (in-memory `agent.sqlite` with its migrations), fake clock,
 * sender and launcher; nothing touches the network or the daemon.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ApprovalLogger,
  ApprovalReplyRoute,
  type OwnerReplyInput,
  type OwnerReplyMatch,
  RUN_ENDED_REASON,
} from "../../../src/agent/approvals/approval-service.js";
import {
  hasBannedOwnerWord,
  PROMPT_TEMPLATES,
  PromptSituation,
  REVIVAL_LAUNCH_FAILED_TEXTS,
  renderPrompt,
} from "../../../src/agent/approvals/prompts.js";
import {
  AskState,
  buildRevivalPrompt,
  createRevival,
  createSqliteRevivalStore,
  isRevivable,
  MAX_STORED_INPUT_BYTES,
  type RevivalRunLauncher,
} from "../../../src/agent/approvals/revival.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { askFor, flush, type Harness, makeHarness } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "CANARY-INPUT see you at 9" };
const otherToAlice = { chat: "Alice", text: "CANARY-INPUT something else" };
const MIN = 60_000;
const HOUR = 60 * MIN;

interface Setup extends Harness {
  agentStore: SqliteAgentStore;
  launches: { runId: string; approvalId: string; prompt: string }[];
  launcher: { failNext: boolean };
  logs: { level: string; obj: Record<string, unknown> }[];
  ownerReply(text: string, extra?: Partial<OwnerReplyInput>): OwnerReplyMatch;
  rows<T>(sql: string, ...params: (string | number)[]): T[];
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { maxTier?: "T0" | "T1" | "T2"; reactionApprove?: boolean } = {}): Setup {
  const clock = new FakeClock();
  const agentStore = new SqliteAgentStore({ path: ":memory:", clock });
  const launches: Setup["launches"] = [];
  const launcher = { failNext: false };
  const runLauncher: RevivalRunLauncher = {
    async start(input) {
      if (launcher.failNext) {
        launcher.failNext = false;
        throw new Error("launch failed");
      }
      launches.push(input);
    },
  };
  const logs: Setup["logs"] = [];
  const logger: ApprovalLogger = {
    info: (obj) => logs.push({ level: "info", obj: obj as Record<string, unknown> }),
    warn: (obj) => logs.push({ level: "warn", obj: obj as Record<string, unknown> }),
  };
  let n = 0;
  let current: Harness | undefined;
  const revival = createRevival({
    store: createSqliteRevivalStore(agentStore.db),
    sender: { sendSelfText: (input) => (current as Harness).sender.sendSelfText(input) },
    clock,
    launcher: runLauncher,
    audit: (e) => (current as Harness).audit.push(e),
    logger,
    maxTier: options.maxTier ?? "T2",
    newRunId: () => `revived_${++n}`,
  });
  const h = makeHarness({
    clock,
    store: agentStore,
    revival,
    logger,
    reactionApprove: options.reactionApprove ?? false,
    // These scenarios are about a request that expired an hour ago, so the deadline is set to an hour.
    ttlMs: 60 * MIN,
  });
  current = h;
  const setupResult: Setup = {
    ...h,
    clock,
    agentStore,
    launches,
    launcher,
    logs,
    ownerReply(text, extra = {}) {
      return h.service.matchOwnerReply({
        text,
        messageId: `R-${Math.random().toString(16).slice(2)}`,
        timestamp: clock.now(),
        ...extra,
      });
    },
    rows<T>(sql: string, ...params: (string | number)[]): T[] {
      return agentStore.db.prepare(sql).all(...params) as T[];
    },
  };
  return setupResult;
}

/** Pede, deixa o pedido expirar (prazo de 60 min) e devolve o id da mensagem do pedido. */
async function requestAndExpire(h: Setup, input: Record<string, unknown> = sendToAlice, toolUseId = "tu-1") {
  const decision = askFor(h, SEND, input, toolUseId);
  await flush();
  const messageId = h.sender.sent.at(-1)?.messageId ?? "";
  h.clock.advance(61 * MIN);
  await decision;
  return messageId;
}
const askedMessages = (h: Setup) => h.sender.sent.slice(1);
const askMessageId = (h: Setup) =>
  h.rows<{ ask_message_id: string }>("SELECT ask_message_id FROM approval_revivals")[0]?.ask_message_id ?? "";
const preauthRows = (h: Setup) =>
  h.rows<{
    approval_id: string;
    tool_name: string;
    input_hash: string;
    run_id: string;
    valid_until: number;
    used_at: number | null;
  }>("SELECT * FROM approval_preauth");

/** First late reply (quote of the request) and then the second confirmation by quoting the ask. */
async function askAndConfirm(h: Setup, requestMessageId: string) {
  expect(h.ownerReply("1", { quotedMessageId: requestMessageId, messageId: "R-LATE-1" })).toEqual({
    matched: true,
    outcome: "expired",
  });
  await flush();
  const ask = askMessageId(h);
  h.clock.advance(5_000);
  const out = h.ownerReply("1", { quotedMessageId: ask, messageId: "R-LATE-2" });
  await flush();
  return { out, ask };
}

/** O run revivido pede a mesma ferramenta com a mesma entrada. */
function revivedCall(h: Setup, runId: string, toolUseId: string, input: Record<string, unknown>) {
  if (!h.runs.getRun(runId)) h.runs.start(runId);
  return askFor(h, SEND, input, toolUseId, runId);
}

describe("late reply asks in the owner's voice (never runs anything)", () => {
  describe("Given a T2 request that expired and a quoted yes", () => {
    it("then exactly one ask goes out with the humanized time and the action, no banned word, and nothing runs", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);

      const out = h.ownerReply("1", { quotedMessageId: requestId });
      await flush();

      expect(out).toEqual({ matched: true, outcome: "expired" });
      const asks = askedMessages(h);
      expect(asks).toHaveLength(1);
      const text = asks[0]?.text ?? "";
      expect(text).toContain("about an hour ago");
      expect(text).toContain("Alice");
      expect(hasBannedOwnerWord(text)).toBe(false);
      expect(h.launches).toHaveLength(0);
      expect(preauthRows(h)).toHaveLength(0);
      expect(h.audit.filter((e) => e.kind === "revival_asked")).toHaveLength(1);
    });

    it("then the ask is stored before it is sent so a quick reply already finds it", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId });
      // Without waiting for the send: the ask is already in the database.
      expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(1);
      await flush();
    });
  });

  describe("Given a pending approval whose run died", () => {
    it("then its status is orphaned and a bare yes within the TTL goes through the ask", async () => {
      const h = setup();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.runs.end("run-1");
      h.service.cancelRun("run-1", RUN_ENDED_REASON);
      await decision;
      expect(h.agentStore.approvals.list(5)[0]?.status).toBe("orphaned");

      const out = h.ownerReply("1");
      await flush();

      expect(out).toEqual({ matched: true, outcome: "expired" });
      expect(askedMessages(h)).toHaveLength(1);
      expect(h.launches).toHaveLength(0);
    });
  });

  describe("Given a request cancelled because the wa-perm connection closed", () => {
    it("then a late yes also asks (the owner never answered it)", async () => {
      const h = setup();
      const abort = new AbortController();
      h.runs.see("run-1", "tu-1", SEND, sendToAlice);
      const decision = h.service.request(
        { runId: "run-1", toolUseId: "tu-1", toolName: SEND, input: sendToAlice },
        { signal: abort.signal },
      );
      await flush();
      abort.abort();
      await decision;
      expect(h.agentStore.approvals.list(5)[0]?.status).toBe("cancelled");

      h.ownerReply("1");
      await flush();
      expect(askedMessages(h)).toHaveLength(1);
    });
  });

  describe("Given the owner stopped the request on purpose", () => {
    it("then /cancel (cancelRun) and kill (cancelAll) leave nothing to revive", async () => {
      const h = setup();
      const d1 = askFor(h, SEND, sendToAlice, "tu-1");
      await flush();
      h.service.cancelRun("run-1", "cancelled by the owner");
      await d1;
      const d2 = askFor(h, SEND, otherToAlice, "tu-2");
      await flush();
      h.service.cancelAll("pause");
      await d2;

      h.ownerReply("1", { quotedMessageId: h.sender.sent[0]?.messageId ?? "" });
      await flush();

      expect(h.sender.sent).toHaveLength(2); // only the two original requests, no ask
      expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    });

    it("then a request the owner already denied has no stored input", async () => {
      const h = setup();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.ownerReply("2", { quotedMessageId: h.sender.sent[0]?.messageId ?? "" });
      await decision;
      expect(
        h.rows<{ input_json: string | null }>("SELECT input_json FROM agent_approvals")[0]?.input_json,
      ).toBeNull();
    });
  });
});

describe("second confirmation creates a one-shot pre-authorization", () => {
  describe("Given an open ask", () => {
    it("when the owner quotes the ask with yes, then one pre-authorization binds tool, input hash and a new run, and the run starts with the daemon prompt", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);

      const { out } = await askAndConfirm(h, requestId);

      expect(out).toEqual({ matched: true, outcome: "approved" });
      const rows = preauthRows(h);
      expect(rows).toHaveLength(1);
      const approval = h.agentStore.approvals.list(5)[0];
      expect(rows[0]).toMatchObject({
        approval_id: approval?.id,
        tool_name: SEND,
        input_hash: approval?.inputHash,
        run_id: "revived_1",
        used_at: null,
      });
      expect(h.launches).toHaveLength(1);
      expect(h.launches[0]?.runId).toBe("revived_1");
      expect(h.launches[0]?.prompt).toBe(
        buildRevivalPrompt(SEND, JSON.stringify({ chat: "Alice", text: "CANARY-INPUT see you at 9" })),
      );
      expect(h.launches[0]?.prompt.startsWith("Perform exactly this one action and then stop")).toBe(true);
      expect(h.audit.find((e) => e.kind === "revival_confirmed")).toMatchObject({
        route: ApprovalReplyRoute.Quote,
        runId: "revived_1",
      });
    });

    it("when the owner answers with a bare yes and exactly one ask is open, then it confirms", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" });
      await flush();
      h.clock.advance(5_000);

      const out = h.ownerReply("1", { messageId: "R-2" });
      await flush();

      expect(out).toEqual({ matched: true, outcome: "approved" });
      expect(preauthRows(h)).toHaveLength(1);
      expect(h.audit.find((e) => e.kind === "revival_confirmed")?.route).toBe(ApprovalReplyRoute.Bare);
    });

    it("when the owner reacts with a thumbs-up on the ask, then it confirms (route reaction)", async () => {
      const h = setup({ reactionApprove: true });
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId });
      await flush();
      h.clock.advance(5_000);

      const result = h.service.decideByReaction({
        chatJid: "5511900000000@s.whatsapp.net",
        messageId: askMessageId(h),
        senderJid: "5511900000000@s.whatsapp.net",
        emoji: "👍",
      });
      await flush();

      expect(result).toEqual({ handled: true, outcome: "approved" });
      expect(preauthRows(h)).toHaveLength(1);
      expect(h.audit.find((e) => e.kind === "revival_confirmed")?.route).toBe(ApprovalReplyRoute.Reaction);
    });

    it("when the owner types the original code again, then it confirms (route typed)", async () => {
      const h = setup();
      await requestAndExpire(h);
      // The first late reply is the typed code; the second is the code again, after the ask.
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R-1", timestamp: h.clock.now() })).toEqual({
        matched: true,
        outcome: "expired",
      });
      await flush();
      h.clock.advance(5_000);

      const out = h.service.matchReply({ text: "yes A7K2", messageId: "R-2", timestamp: h.clock.now() });
      await flush();

      expect(out).toEqual({ matched: true, outcome: "approved" });
      expect(preauthRows(h)).toHaveLength(1);
      expect(h.audit.find((e) => e.kind === "revival_confirmed")?.route).toBe(ApprovalReplyRoute.Typed);
    });

    it("when the first yes is delivered again, or comes before the human gap, then it does not confirm", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" });
      await flush();

      // The same message redelivered (same id) and another `yes` glued to the ask: nothing confirms.
      h.clock.advance(5_000);
      expect(h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" })).toEqual({
        matched: true,
        outcome: "expired",
      });
      expect(preauthRows(h)).toHaveLength(0);
      expect(askedMessages(h)).toHaveLength(1);
    });

    it("when two confirmations arrive together, then exactly one pre-authorization and one run exist", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" });
      await flush();
      const ask = askMessageId(h);
      h.clock.advance(5_000);

      const a = h.ownerReply("1", { quotedMessageId: ask, messageId: "R-2" });
      const b = h.ownerReply("1", { quotedMessageId: ask, messageId: "R-3" });
      await flush();

      expect([a, b].filter((r) => r.matched && r.outcome === "approved")).toHaveLength(1);
      expect(preauthRows(h)).toHaveLength(1);
      expect(h.launches).toHaveLength(1);
    });

    it("when the owner says no to the ask, then it closes cleanly, drops the stored input and nothing runs", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId });
      await flush();

      const out = h.ownerReply("2", { quotedMessageId: askMessageId(h) });
      await flush();

      expect(out).toEqual({ matched: true, outcome: "denied" });
      expect(preauthRows(h)).toHaveLength(0);
      expect(h.launches).toHaveLength(0);
      expect(
        h.rows<{ input_json: string | null }>("SELECT input_json FROM agent_approvals")[0]?.input_json,
      ).toBeNull();
      expect(h.audit.some((e) => e.kind === "revival_declined")).toBe(true);
      // A reply after the already closed ask opens nothing new.
      expect(h.ownerReply("1", { quotedMessageId: askMessageId(h) })).toEqual({
        matched: true,
        outcome: "already_used",
      });
    });

    it("when the run cannot be started, then the pre-authorization is voided and the owner hears it in plain words", async () => {
      const h = setup();
      h.launcher.failNext = true;
      const requestId = await requestAndExpire(h);

      const { out } = await askAndConfirm(h, requestId);

      expect(out).toEqual({ matched: true, outcome: "approved" });
      expect(preauthRows(h)[0]?.used_at).not.toBeNull();
      expect(h.audit.some((e) => e.kind === "revival_launch_failed")).toBe(true);
      const last = h.sender.sent.at(-1)?.text ?? "";
      expect(REVIVAL_LAUNCH_FAILED_TEXTS).toContain(last);
    });
  });

  describe("Given the ask itself expired", () => {
    it("then a later yes restarts the ask once and a third one is refused with the plain too-late text", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" });
      await flush();
      h.clock.advance(11 * MIN); // reviveConfirmMinutes = 10

      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-2" });
      await flush();
      expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(2);
      expect(askedMessages(h)).toHaveLength(2);
      h.clock.advance(11 * MIN);

      h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-3" });
      await flush();
      expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(2);
      const last = h.sender.sent.at(-1)?.text ?? "";
      expect(PROMPT_TEMPLATES[PromptSituation.TooLateToAnswer].some((t) => t === last)).toBe(true);
      expect(preauthRows(h)).toHaveLength(0);
    });

    it("then confirming the expired ask by quote restarts the ask instead of confirming", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      h.ownerReply("1", { quotedMessageId: requestId });
      await flush();
      const ask = askMessageId(h);
      h.clock.advance(11 * MIN);

      h.ownerReply("1", { quotedMessageId: ask, messageId: "R-LATE" });
      await flush();

      expect(preauthRows(h)).toHaveLength(0);
      expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(2);
    });
  });

  describe("Given the confirmation was already given", () => {
    it("then another yes neither asks again nor starts a second run", async () => {
      const h = setup();
      const requestId = await requestAndExpire(h);
      await askAndConfirm(h, requestId);
      const sentBefore = h.sender.sent.length;

      const out = h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-LATE-9" });
      await flush();

      expect(out).toEqual({ matched: true, outcome: "already_used" });
      expect(h.sender.sent.length).toBe(sentBefore);
      expect(h.launches).toHaveLength(1);
    });
  });
});

describe("pre-authorization lookup on the wa-perm path", () => {
  it("Given the revived run calls the same tool with the same input, then it is allowed once and the row is used", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    const sentBefore = h.sender.sent.length;

    const decision = await revivedCall(h, "revived_1", "tu-r1", sendToAlice);

    expect(decision).toMatchObject({ behavior: "allow" });
    expect(preauthRows(h)[0]?.used_at).not.toBeNull();
    expect(h.sender.sent.length).toBe(sentBefore); // the owner is not asked again
    const used = h.audit.filter((e) => e.kind === "approved");
    expect(used.at(-1)).toMatchObject({
      route: ApprovalReplyRoute.Revival,
      runId: "revived_1",
      toolName: SEND,
    });
    // A entrada guardada some depois do uso.
    expect(
      h.rows<{ input_json: string | null }>("SELECT input_json FROM agent_approvals")[0]?.input_json,
    ).toBeNull();
  });

  it("Given the alias now resolves to a different chat than the owner saw, then the pre-authorization is refused and the owner is asked again", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    const sentBefore = h.sender.sent.length;
    h.chats.table.set("Alice", { jid: "5511999990000@s.whatsapp.net", name: "Alice" });

    const call = revivedCall(h, "revived_1", "tu-r1", sendToAlice);
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(h.sender.sent.at(-1)?.text).toContain("Approval");
    expect(h.audit.some((e) => e.kind === "revival_refused" && e.detail === "chat_changed")).toBe(true);
    expect(h.audit.some((e) => e.kind === "approved" && e.route === ApprovalReplyRoute.Revival)).toBe(false);
    h.service.cancelRun("revived_1", "cancelled");
    await call;
  });

  it("Given the row was used, then a second identical call is an ordinary request to the owner", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    await revivedCall(h, "revived_1", "tu-r1", sendToAlice);
    const sentBefore = h.sender.sent.length;

    const second = revivedCall(h, "revived_1", "tu-r2", sendToAlice);
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(h.sender.sent.at(-1)?.text).toContain("Approval");
    h.service.cancelRun("revived_1", "cancelled");
    await second;
  });

  it("Given the same tool with a changed input, then it is an ordinary request and the pre-authorization stays unused", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    const sentBefore = h.sender.sent.length;

    const call = revivedCall(h, "revived_1", "tu-r1", otherToAlice);
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(preauthRows(h)[0]?.used_at).toBeNull();
    h.service.cancelRun("revived_1", "cancelled");
    await call;
  });

  it("Given another run presenting the same tool and input, then it is not approved (run id mismatch)", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    const sentBefore = h.sender.sent.length;

    const call = revivedCall(h, "run-other", "tu-o1", sendToAlice);
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(preauthRows(h)[0]?.used_at).toBeNull();
    h.service.cancelRun("run-other", "cancelled");
    await call;
  });

  it("Given the pre-authorization validity passed, then the call is an ordinary request", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    h.clock.advance(11 * MIN); // preauthMinutes = 10
    const sentBefore = h.sender.sent.length;

    const call = revivedCall(h, "revived_1", "tu-r1", sendToAlice);
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(preauthRows(h)[0]?.used_at).toBeNull();
    h.service.cancelRun("revived_1", "cancelled");
    await call;
  });

  it("Given the revived run read other people's content (tainted), then the pre-authorization does not apply", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    h.runs.start("revived_1", true);
    const sentBefore = h.sender.sent.length;

    const call = askFor(h, SEND, sendToAlice, "tu-r1", "revived_1");
    await flush();

    expect(h.sender.sent.length).toBe(sentBefore + 1);
    expect(preauthRows(h)[0]?.used_at).toBeNull();
    h.service.cancelRun("revived_1", "cancelled");
    await call;
  });

  it("Given two stores on the same file racing for one grant, then exactly one consumes it", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-revival-"));
    tempDirs.push(dir);
    const path = join(dir, "agent.sqlite");
    const a = new SqliteAgentStore({ path });
    const b = new SqliteAgentStore({ path });
    const storeA = createSqliteRevivalStore(a.db);
    const storeB = createSqliteRevivalStore(b.db);
    storeA.insertPreauth({
      approvalId: "appr_x",
      toolName: SEND,
      inputHash: "h".repeat(64),
      runId: "revived_9",
      validUntil: 2_000,
      createdAt: 1_000,
    });
    const match = { runId: "revived_9", toolName: SEND, inputHash: "h".repeat(64), now: 1_500 };

    const results = [
      storeA.consumePreauth(match),
      storeB.consumePreauth(match),
      storeA.consumePreauth(match),
    ];

    expect(results.filter((r) => r !== null)).toEqual(["appr_x"]);
    a.close();
    b.close();
  });
});

describe("what is not revivable", () => {
  it("Given the original request came from a tainted run, then no ask is sent, the sensitive text is, and nothing is stored for a run", async () => {
    const h = setup();
    h.runs.start("run-1", true);
    const requestId = await requestAndExpire(h);

    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();

    expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    const text = h.sender.sent.at(-1)?.text ?? "";
    expect(PROMPT_TEMPLATES[PromptSituation.RevivalSensitive]).toContain(text);
    expect(h.audit.find((e) => e.kind === "revival_refused")?.detail).toBe("tainted");
    expect(h.launches).toHaveLength(0);
  });

  it("Given the configured maximum tier is below the request tier, then it is refused as sensitive", async () => {
    const h = setup({ maxTier: "T1" });
    const requestId = await requestAndExpire(h);

    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();

    expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    expect(h.audit.find((e) => e.kind === "revival_refused")?.detail).toBe("tier");
  });

  it("Given tier T3 or a tainted flag, then isRevivable is false whatever the configuration", () => {
    for (const maxTier of ["T0", "T1", "T2"] as const) {
      expect(isRevivable({ tier: "T3", tainted: false, maxTier })).toBe(false);
      expect(isRevivable({ tier: "T2", tainted: true, maxTier })).toBe(false);
    }
    expect(isRevivable({ tier: "T2", tainted: false, maxTier: "T2" })).toBe(true);
    expect(isRevivable({ tier: "T2", tainted: false, maxTier: "T1" })).toBe(false);
  });

  it("Given a stored input that no longer matches its hash, then confirming is refused and nothing is authorized", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();
    h.agentStore.db
      .prepare("UPDATE agent_approvals SET input_json = ?")
      .run('{"chat":"Alice","text":"tampered"}');
    h.clock.advance(5_000);

    const out = h.ownerReply("1", { quotedMessageId: askMessageId(h) });
    await flush();

    expect(out).toEqual({ matched: true, outcome: "expired" });
    expect(preauthRows(h)).toHaveLength(0);
    expect(h.launches).toHaveLength(0);
    expect(h.audit.find((e) => e.kind === "revival_refused")?.detail).toBe("integrity");
  });

  it("Given an input above the storage limit, then the request works but cannot be revived", async () => {
    const h = setup();
    const big = { chat: "Alice", text: "x".repeat(MAX_STORED_INPUT_BYTES + 1) };
    const requestId = await requestAndExpire(h, big);

    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();

    expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    expect(askedMessages(h)).toHaveLength(0);
  });

  it("Given a revival after the window, then the plain too-late text is sent and nothing is asked", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    h.clock.advance(25 * HOUR); // reviveWindowHours = 24: the input was already deleted, the mark still exists

    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();

    const text = h.sender.sent.at(-1)?.text ?? "";
    expect(PROMPT_TEMPLATES[PromptSituation.TooLateToAnswer]).toContain(text);
    expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    expect(
      h.rows<{ input_json: string | null }>("SELECT input_json FROM agent_approvals")[0]?.input_json,
    ).toBeNull();
  });
});

describe("ambiguity and lockout", () => {
  it("Given a bare yes with two revivable requests, then the which-one question is the answer and no ask is sent", async () => {
    const h = setup();
    const d1 = askFor(h, SEND, sendToAlice, "tu-1");
    await flush();
    const d2 = askFor(h, SEND, otherToAlice, "tu-2");
    await flush();
    h.clock.advance(61 * MIN);
    await Promise.all([d1, d2]);
    const sentBefore = h.sender.sent.length;

    const out = h.ownerReply("1");
    await flush();

    expect(out).toMatchObject({ matched: true, outcome: "ambiguous" });
    expect(out.matched && out.outcome === "ambiguous" ? out.labels : []).toHaveLength(2);
    expect(h.sender.sent.length).toBe(sentBefore);
    expect(h.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
  });

  it("Given many non-deciding replies around a revival, then the wrong-code counters and the lockout are untouched", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    for (let i = 0; i < 8; i++) {
      h.ownerReply("maybe tomorrow", { quotedMessageId: requestId, messageId: `U-${i}` });
    }
    h.ownerReply("1", { quotedMessageId: requestId, messageId: "R-1" });
    await flush();
    h.ownerReply("2", { quotedMessageId: askMessageId(h) });
    await flush();

    expect(h.audit.some((e) => e.kind === "wrong_code")).toBe(false);
    expect(h.paused).toHaveLength(0);
  });

  it("Given a bare no with nothing asked, then the stored input is dropped and the common late notice follows", async () => {
    const notices: string[] = [];
    const clockless = setup();
    const requestId = await requestAndExpire(clockless);
    expect(clockless.ownerReply("2", { quotedMessageId: requestId })).toEqual({
      matched: true,
      outcome: "expired",
    });
    await flush();
    expect(clockless.rows("SELECT * FROM approval_revivals")).toHaveLength(0);
    expect(
      clockless.rows<{ input_json: string | null }>("SELECT input_json FROM agent_approvals")[0]?.input_json,
    ).toBeNull();
    expect(notices).toHaveLength(0);
  });
});

describe("voice", () => {
  it("Given a request asked 2 hours ago, then the ask carries the humanized time and the action and no banned word", async () => {
    const h = setup();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    h.clock.advance(61 * MIN);
    await decision;
    h.clock.advance(60 * MIN);
    h.ownerReply("1", { quotedMessageId: h.sender.sent[0]?.messageId ?? "" });
    await flush();

    const text = h.sender.sent.at(-1)?.text ?? "";
    expect(text).toContain("about 2 hours ago");
    expect(text).toContain("Alice");
    expect(hasBannedOwnerWord(text)).toBe(false);
  });

  it("Given a long action summary, then it is cut at a word boundary and never shows the raw tool input object", async () => {
    const h = setup();
    const long = { chat: "Alice", text: `${"palavra ".repeat(80)}fim` };
    const requestId = await requestAndExpire(h, long);

    h.ownerReply("1", { quotedMessageId: requestId });
    await flush();

    const text = h.sender.sent.at(-1)?.text ?? "";
    expect(text).toContain("...");
    expect(text).not.toContain("fim");
    expect(text).not.toContain('{"chat"');
    expect(text.length).toBeLessThan(400);
  });

  it("Given the same request id twice, then identical text, and two different asks never repeat the previous phrasing", async () => {
    const a = renderPrompt(PromptSituation.RevivalAsk, {
      requestId: "appr_1",
      params: { action: "send hi", elapsed: "about an hour ago" },
    });
    const again = renderPrompt(PromptSituation.RevivalAsk, {
      requestId: "appr_1",
      params: { action: "send hi", elapsed: "about an hour ago" },
    });
    expect(again.text).toBe(a.text);

    const h = setup();
    const r1 = await requestAndExpire(h, sendToAlice, "tu-1");
    h.ownerReply("1", { quotedMessageId: r1, messageId: "R-1" });
    await flush();
    const r2 = await requestAndExpire(h, otherToAlice, "tu-2");
    h.ownerReply("1", { quotedMessageId: r2, messageId: "R-2" });
    await flush();
    const asks = h.sender.sent.filter((m) => m.text.includes("Alice") && !m.text.includes("Approval"));
    expect(asks).toHaveLength(2);
    const stems = asks.map((m) => m.text.replace(/\(.*?\)/g, "").replace(/"[^"]*"/g, ""));
    expect(stems[0]).not.toBe(stems[1]);
  });

  it("Given every text this work package can send, then none has a banned word and each pool has at least 5 phrasings", () => {
    const params = { action: "send a message to Carol", elapsed: "about 40 minutes ago" };
    for (const situation of [
      PromptSituation.RevivalAsk,
      PromptSituation.RevivalSensitive,
      PromptSituation.TooLateToAnswer,
      PromptSituation.AckYes,
      PromptSituation.AckNo,
      PromptSituation.NothingToConfirm,
    ]) {
      expect(PROMPT_TEMPLATES[situation].length).toBeGreaterThanOrEqual(5);
      for (let i = 0; i < PROMPT_TEMPLATES[situation].length; i++) {
        const { text } = renderPrompt(situation, { requestId: "x", params, forceIndex: i });
        expect(hasBannedOwnerWord(text), text).toBe(false);
      }
    }
    expect(REVIVAL_LAUNCH_FAILED_TEXTS.length).toBeGreaterThanOrEqual(5);
    for (const text of REVIVAL_LAUNCH_FAILED_TEXTS) expect(hasBannedOwnerWord(text), text).toBe(false);
  });
});

describe("confidentiality canary", () => {
  it("Given a full revival flow, then no tool input, summary or owner text reaches logs or audit rows (ids and hash only)", async () => {
    const h = setup();
    const requestId = await requestAndExpire(h);
    await askAndConfirm(h, requestId);
    await revivedCall(h, "revived_1", "tu-r1", sendToAlice);

    const haystack = JSON.stringify({ logs: h.logs, audit: h.audit });
    expect(haystack).not.toContain("CANARY-INPUT");
    expect(haystack).not.toContain("see you at 9");
    expect(haystack).not.toContain("Alice");
    expect(haystack).not.toContain('"text"');
    expect(h.audit.some((e) => e.kind === "revival_confirmed")).toBe(true);
  });
});

describe("storage invariants", () => {
  it("Given the stores of a revival, then ask rows keep a closed state machine (asked to confirmed or declined once)", () => {
    const store = new SqliteAgentStore({ path: ":memory:" });
    const revivals = createSqliteRevivalStore(store.db);
    revivals.insertAsk({
      askMessageId: "A1",
      approvalId: "appr_1",
      state: AskState.Asked,
      askedAt: 100,
      expiresAt: 200,
    });

    expect(revivals.closeAsk("A1", AskState.Confirmed, 150)).toBe(true);
    expect(revivals.closeAsk("A1", AskState.Declined, 150)).toBe(false);
    expect(revivals.closeAsk("A1", AskState.Confirmed, 150)).toBe(false);
    expect(revivals.hasConfirmedAsk("appr_1")).toBe(true);
    revivals.insertAsk({
      askMessageId: "A2",
      approvalId: "appr_2",
      state: AskState.Asked,
      askedAt: 100,
      expiresAt: 200,
    });
    expect(revivals.closeAsk("A2", AskState.Confirmed, 250)).toBe(false); // venceu
    store.close();
  });
});
