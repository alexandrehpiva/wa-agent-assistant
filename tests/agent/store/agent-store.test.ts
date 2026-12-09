import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentMigrations, RETENTION, SqliteAgentStore } from "../../../src/agent/store/index.js";
import type { ApprovalRecord, InboxRow, RunRecord } from "../../../src/core/agent-ports.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function memoryStore(extra: Parameters<typeof buildAgentMigrations>[0] = []) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock, extraMigrations: extra });
  cleanups.push(() => store.close());
  return { store, clock };
}

const inboxRow = (over: Partial<InboxRow> = {}): InboxRow => ({
  messageId: "M1",
  chatJid: "self@s.whatsapp.net",
  seq: 1,
  source: "phone",
  kind: "text",
  msgTimestamp: 1000,
  receivedAt: 2000,
  status: "queued",
  reason: null,
  runId: null,
  textLen: 5,
  ...over,
});

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: "run_1",
  triggerKind: "phone",
  inboxIds: ["M1"],
  startedAt: 1000,
  endedAt: null,
  status: "running",
  claudeSessionId: "s1",
  model: "sonnet",
  numTurns: null,
  costUsd: null,
  failure: null,
  tainted: false,
  delegatedSessionId: null,
  ...over,
});

const approval = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: "ap1",
  runId: "run_1",
  toolUseId: "tu1",
  toolName: "mcp__wa__wa_send_text",
  inputHash: "h",
  tier: "T2",
  summary: "send hi",
  status: "pending",
  createdAt: 1000,
  expiresAt: 2000,
  decidedAt: null,
  requestMessageId: null,
  decidedByMessageId: null,
  ...over,
});

describe("agent store migrations", () => {
  it("given the migration list, when assembled, then core is V1, memory is V2, extras follow and batch 1 closes the list", () => {
    const order: string[] = [];
    const list = buildAgentMigrations([{ name: "sessions-v1", up: () => order.push("sessions") }]);

    expect(list.map((m) => m.version)).toEqual([1, 2, 3, 4]);
  });

  it("given a fresh store with an extra migration, when opened, then core, memory and extra tables exist", () => {
    const { store } = memoryStore([
      { name: "x", up: (db) => db.exec("CREATE TABLE session_index (session_id TEXT)") },
    ]);

    const tables = (
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);

    for (const name of [
      "agent_state",
      "agent_inbox",
      "agent_outbound",
      "agent_runs",
      "agent_run_tools",
      "agent_approvals",
      "memory_entries",
      "memory_history",
      "session_index",
    ]) {
      expect(tables).toContain(name);
    }
    expect((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(4);
  });

  it("given a database from a newer build, when opened, then it is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-agent-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "agent.sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 99");
    raw.close();

    expect(() => new SqliteAgentStore({ path })).toThrow(/newer/);
  });

  it("given a file path, when created, then the file is 0600 and reopening keeps the data", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-agent-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "sub", "agent.sqlite");
    const first = new SqliteAgentStore({ path });
    first.state.patch({ paused: true, pausedReason: "kept" });
    first.close();

    const second = new SqliteAgentStore({ path });
    cleanups.push(() => second.close());

    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
    expect(second.state.get()).toMatchObject({ paused: true, pausedReason: "kept" });
  });
});

describe("agent state", () => {
  it("given a new store, when read, then it has the documented defaults", () => {
    const { store } = memoryStore();

    expect(store.state.get()).toEqual({
      paused: false,
      pausedReason: null,
      pausedAt: null,
      lastSeq: 0,
      claudeSessionId: null,
      sessionStartedAt: null,
      sessionTurns: 0,
      sessionLastTotalCost: 0,
      personaVersion: 1,
      memoryHashSent: null,
      consecutiveFailures: 0,
    });
  });

  it("given a patch, when applied, then only those fields change and nulls clear values", () => {
    const { store } = memoryStore();
    store.state.patch({ paused: true, pausedReason: "r", consecutiveFailures: 2, sessionTurns: 3 });

    const after = store.state.patch({ pausedReason: null, sessionTurns: 4 });

    expect(after).toMatchObject({
      paused: true,
      pausedReason: null,
      consecutiveFailures: 2,
      sessionTurns: 4,
    });
  });

  it("given a patch that lowers lastSeq, when applied, then the cursor does not go backwards", () => {
    const { store } = memoryStore();
    store.inbox.setCursor(10);

    store.state.patch({ lastSeq: 4 });
    store.inbox.setCursor(7);

    expect(store.inbox.cursor()).toBe(10);
  });
});

describe("main conversation sessions", () => {
  it("Given the main session rotated and many later runs, when asked, then every session the assistant used stays recognised", () => {
    const { store } = memoryStore();
    store.state.patch({ claudeSessionId: "main-1" });
    store.state.patch({ claudeSessionId: "main-2" });
    for (let i = 0; i < 600; i++)
      store.runs.insert(run({ runId: `run_${i}`, claudeSessionId: `other-${i}` }));

    expect(store.mainSessions.has("main-1")).toBe(true);
    expect(store.mainSessions.has("main-2")).toBe(true);
    expect(store.mainSessions.list().sort()).toEqual(["main-1", "main-2"]);
  });

  it("Given a session that only appears in a run, when asked, then it is not a main session", () => {
    const { store } = memoryStore();
    store.runs.insert(run({ claudeSessionId: "stranger" }));

    expect(store.mainSessions.has("stranger")).toBe(false);
  });

  it("Given a file database, when reopened, then the main sessions persist", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-agent-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path });
    first.state.patch({ claudeSessionId: "main-1" });
    first.close();

    const second = new SqliteAgentStore({ path });
    cleanups.push(() => second.close());

    expect(second.mainSessions.has("main-1")).toBe(true);
  });

  it("Given a database from before the table existed, when opened, then the current session is carried over", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-agent-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path });
    first.state.patch({ claudeSessionId: "legacy" });
    first.db.exec("DROP TABLE main_sessions");
    first.close();

    const second = new SqliteAgentStore({ path });
    cleanups.push(() => second.close());

    expect(second.mainSessions.has("legacy")).toBe(true);
  });
});

describe("agent inbox", () => {
  it("given the same (chat, id) twice, when begun, then the second is ignored", () => {
    const { store } = memoryStore();

    expect(store.inbox.begin(inboxRow())).toBe(true);
    expect(store.inbox.begin(inboxRow({ status: "done" }))).toBe(false);
    expect(store.inbox.get("self@s.whatsapp.net", "M1")?.status).toBe("queued");
  });

  it("given setStatus with a patch, when applied, then status, reason and run id change", () => {
    const { store } = memoryStore();
    store.inbox.begin(inboxRow());

    store.inbox.setStatus("M1", "skipped_policy", { reason: "forwarded", runId: "run_9" });

    expect(store.inbox.get("self@s.whatsapp.net", "M1")).toMatchObject({
      status: "skipped_policy",
      reason: "forwarded",
      runId: "run_9",
    });
  });

  it("given running and queued rows, when swept, then both become interrupted and finished rows are untouched", () => {
    const { store } = memoryStore();
    store.inbox.begin(inboxRow({ messageId: "A", status: "running", receivedAt: 10 }));
    store.inbox.begin(inboxRow({ messageId: "B", status: "queued", receivedAt: 20 }));
    store.inbox.begin(inboxRow({ messageId: "C", status: "done", receivedAt: 30 }));

    const swept = store.inbox.sweepInterrupted();

    expect(swept.map((r) => r.messageId)).toEqual(["A", "B"]);
    expect(store.inbox.latestByStatus(["interrupted"], 5).map((r) => r.messageId)).toEqual(["B", "A"]);
    expect(store.inbox.get("self@s.whatsapp.net", "C")?.status).toBe("done");
  });

  it("given no message text column, when inspecting the table, then no message body is stored", () => {
    const { store } = memoryStore();

    const columns = (store.db.prepare("PRAGMA table_info(agent_inbox)").all() as { name: string }[]).map(
      (c) => c.name,
    );

    expect(columns).not.toContain("text");
    expect(columns).toContain("text_len");
  });
});

describe("outbound ledger", () => {
  it("given the same id registered twice, when read, then it exists and the first purpose wins", () => {
    const { store } = memoryStore();
    store.ledger.register({ messageId: "X", chatJid: "c", purpose: "reply", runId: "r" });
    store.ledger.register({ messageId: "X", chatJid: "c", purpose: "cli_send", runId: null });

    const row = store.db
      .prepare("SELECT purpose, run_id FROM agent_outbound WHERE message_id = 'X'")
      .get() as {
      purpose: string;
      run_id: string | null;
    };

    expect(store.ledger.has("c", "X")).toBe(true);
    expect(store.ledger.has("other", "X")).toBe(false);
    expect(row).toEqual({ purpose: "reply", run_id: "r" });
  });

  it("given old and new entries, when pruned by age, then only the old ones go", () => {
    const { store, clock } = memoryStore();
    store.ledger.register({ messageId: "OLD", chatJid: "c", purpose: "reply", runId: null });
    clock.advance(RETENTION.ledgerMs + 1);
    store.ledger.register({ messageId: "NEW", chatJid: "c", purpose: "reply", runId: null });

    const removed = store.ledger.prune(RETENTION.ledgerMs);

    expect(removed).toBe(1);
    expect(store.ledger.has("c", "OLD")).toBe(false);
    expect(store.ledger.has("c", "NEW")).toBe(true);
  });
});

describe("outbound lookup", () => {
  it("given a registered voice reply, when looked up, then purpose, run and created_at come back; an unknown id is null", () => {
    const { store, clock } = memoryStore();
    store.ledger.register({ messageId: "V1", chatJid: "c", purpose: "voice_reply", runId: null });

    expect(store.outbound.get("c", "V1")).toEqual({
      chatJid: "c",
      messageId: "V1",
      purpose: "voice_reply",
      runId: null,
      createdAt: clock.now(),
    });
    expect(store.outbound.get("c", "NOPE")).toBeNull();
    expect(store.outbound.get("other", "V1")).toBeNull();
  });

  it("given the parts of a reply and other outputs, when listed by run, then only that run, chat and purpose come back, ordered by created_at then id", () => {
    const { store, clock } = memoryStore();
    store.ledger.register({ messageId: "B", chatJid: "c", purpose: "reply", runId: "r1" });
    store.ledger.register({ messageId: "A", chatJid: "c", purpose: "reply", runId: "r1" });
    clock.advance(10);
    store.ledger.register({ messageId: "0LATER", chatJid: "c", purpose: "reply", runId: "r1" });
    store.ledger.register({ messageId: "NOTICE", chatJid: "c", purpose: "notice", runId: "r1" });
    store.ledger.register({ messageId: "OTHER_RUN", chatJid: "c", purpose: "reply", runId: "r2" });
    store.ledger.register({ messageId: "OTHER_CHAT", chatJid: "d", purpose: "reply", runId: "r1" });
    store.ledger.register({ messageId: "NO_RUN", chatJid: "c", purpose: "reply", runId: null });

    const ids = store.outbound.listByRun("c", "r1", "reply").map((e) => e.messageId);

    expect(ids).toEqual(["A", "B", "0LATER"]);
  });
});

describe("runs and approvals", () => {
  it("given a run, when inserted, updated and listed, then lists are newest first and booleans round-trip", () => {
    const { store } = memoryStore();
    store.runs.insert(run({ runId: "run_1", startedAt: 1000 }));
    store.runs.insert(run({ runId: "run_2", startedAt: 2000, inboxIds: ["a", "b"] }));

    store.runs.update("run_1", {
      status: "ok",
      endedAt: 1500,
      costUsd: 0.25,
      tainted: true,
      failure: null,
      numTurns: 3,
    });

    expect(store.runs.list(10).map((r) => r.runId)).toEqual(["run_2", "run_1"]);
    expect(store.runs.get("run_1")).toMatchObject({
      status: "ok",
      costUsd: 0.25,
      tainted: true,
      numTurns: 3,
    });
    expect(store.runs.get("run_2")?.inboxIds).toEqual(["a", "b"]);
    expect(store.runs.get("missing")).toBeNull();
  });

  it("given runs at several times, when summing, then count and cost cover only the window", () => {
    const { store } = memoryStore();
    store.runs.insert(run({ runId: "a", startedAt: 100, costUsd: 1 }));
    store.runs.insert(run({ runId: "b", startedAt: 500, costUsd: 0.5 }));
    store.runs.insert(run({ runId: "c", startedAt: 900, costUsd: null }));

    expect(store.runs.countSince(400)).toBe(2);
    expect(store.runs.costSince(400)).toBe(0.5);
    expect(store.runs.costSince(0)).toBe(1.5);
  });

  it("Given a transcript correction run, when counting and summing, then it is left out of the hourly count but its cost counts", () => {
    const { store } = memoryStore();
    store.runs.insert(run({ runId: "a", startedAt: 500, costUsd: 0.5 }));
    store.runs.insert(run({ runId: "fix", startedAt: 600, costUsd: 0.25, triggerKind: "transcript_fix" }));

    expect(store.runs.countSince(400)).toBe(1);
    expect(store.runs.costSince(400)).toBe(0.75);
  });

  it("Given a voice transcript, when recorded and read back, then the raw and the used text and the outcome round-trip", () => {
    const { store } = memoryStore();
    store.voiceTranscripts.record({
      chatJid: "self@s.whatsapp.net",
      messageId: "V1",
      rawText: "the acai bay",
      usedText: "the Acme Pay",
      outcome: "corrected",
      at: 1000,
    });

    expect(store.voiceTranscripts.get("self@s.whatsapp.net", "V1")).toEqual({
      chatJid: "self@s.whatsapp.net",
      messageId: "V1",
      rawText: "the acai bay",
      usedText: "the Acme Pay",
      outcome: "corrected",
      at: 1000,
    });
    expect(store.voiceTranscripts.get("self@s.whatsapp.net", "V2")).toBeNull();
  });

  it("given an approval, when stored, then only the code hash is kept and pending lists work", () => {
    const { store } = memoryStore();
    store.approvals.insert(approval(), "code-hash");
    store.approvals.insert(approval({ id: "ap2", createdAt: 1500, status: "approved" }), "code-hash-2");

    store.approvals.update("ap1", { status: "denied", decidedAt: 1200, decidedByMessageId: "M9" });

    expect(store.approvals.listPending()).toEqual([]);
    expect(store.approvals.get("ap1")).toMatchObject({ status: "denied", decidedByMessageId: "M9" });
    expect(store.approvals.list(5).map((a) => a.id)).toEqual(["ap2", "ap1"]);
    const columns = (store.db.prepare("PRAGMA table_info(agent_approvals)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(columns).toContain("code_hash");
    expect(columns).not.toContain("code");
  });

  it("given tool records, when recorded, then they are numbered per run", () => {
    const { store } = memoryStore();
    const base = { runId: "run_1", at: 1, tier: "T0", decision: "auto", target: null, summary: null };

    store.runs.recordTool({ ...base, toolName: "a" });
    store.runs.recordTool({ ...base, toolName: "b" });

    expect(store.db.prepare("SELECT n, tool_name FROM agent_run_tools ORDER BY n").all()).toEqual([
      { n: 1, tool_name: "a" },
      { n: 2, tool_name: "b" },
    ]);
  });
});

describe("boot sweep and retention", () => {
  it("given running work and a pending approval, when the daemon boots, then everything in flight is closed out", () => {
    const { store } = memoryStore();
    store.inbox.begin(inboxRow({ status: "running" }));
    store.runs.insert(run());
    store.approvals.insert(approval(), "h");

    const sweep = store.sweepBoot();

    expect(sweep).toMatchObject({ runs: 1, approvals: 1 });
    expect(sweep.inbox).toHaveLength(1);
    expect(store.runs.get("run_1")?.status).toBe("interrupted");
    expect(store.approvals.get("ap1")?.status).toBe("cancelled");
    expect(store.sweepBoot()).toMatchObject({ runs: 0, approvals: 0, inbox: [] });
  });

  it("given 90-day-old rows, when pruned, then inbox, runs, tools and approvals older than retention are removed", () => {
    const { store, clock } = memoryStore();
    store.inbox.begin(inboxRow({ messageId: "OLD", receivedAt: clock.now() }));
    store.runs.insert(run({ runId: "old_run", startedAt: clock.now() }));
    store.runs.recordTool({
      runId: "old_run",
      at: 1,
      toolName: "t",
      tier: null,
      decision: "auto",
      target: null,
      summary: null,
    });
    store.approvals.insert(approval({ id: "old_ap", createdAt: clock.now() }), "h");
    clock.advance(RETENTION.inboxRunsApprovalsMs + 1000);
    store.inbox.begin(inboxRow({ messageId: "NEW", receivedAt: clock.now() }));
    store.runs.insert(run({ runId: "new_run", startedAt: clock.now() }));

    const removed = store.prune();

    expect(removed).toBe(4);
    expect(store.inbox.has("self@s.whatsapp.net", "OLD")).toBe(false);
    expect(store.inbox.has("self@s.whatsapp.net", "NEW")).toBe(true);
    expect(store.runs.get("old_run")).toBeNull();
    expect(store.runs.get("new_run")).not.toBeNull();
    expect(store.approvals.get("old_ap")).toBeNull();
  });

  it("given close called twice, when closing, then it is idempotent", () => {
    const { store } = memoryStore();

    store.close();

    expect(() => store.close()).not.toThrow();
  });
});

describe("trusted log", () => {
  it("Given owner and daemon entries, when reading recent ones, then they come oldest first, limited to the newest and cut by age", () => {
    const { store, clock } = memoryStore();
    const now = clock.now();
    store.trustedLog.add({ kind: "owner", text: "um", at: now - 3000 });
    store.trustedLog.add({ kind: "daemon", text: "dois", at: now - 2000 });
    store.trustedLog.add({ kind: "owner", text: "tres", at: now - 1000 });
    expect(store.trustedLog.recent(now - 2500, 10).map((e) => e.text)).toEqual(["dois", "tres"]);
    expect(store.trustedLog.recent(0, 2).map((e) => e.text)).toEqual(["dois", "tres"]);
  });

  it("Given entries older than the retention, when pruning, then only they are removed", () => {
    const { store, clock } = memoryStore();
    store.trustedLog.add({ kind: "owner", text: "velho", at: clock.now() - RETENTION.trustedLogMs - 1 });
    store.trustedLog.add({ kind: "owner", text: "new", at: clock.now() });
    store.prune();
    expect(store.trustedLog.recent(0, 10).map((e) => e.text)).toEqual(["new"]);
  });
});

describe("split messages in the outbound ledger", () => {
  it("Given the parts of two voice echoes registered with their voice notes and a later echo of the same note, When the siblings of one part are asked, Then only the parts sent together with it come back", () => {
    const { store, clock } = memoryStore();
    store.ledger.register({
      messageId: "E1",
      chatJid: "c",
      purpose: "transcript_echo",
      runId: null,
      sourceMessageId: "V1",
    });
    store.ledger.register({
      messageId: "E2",
      chatJid: "c",
      purpose: "transcript_echo",
      runId: null,
      sourceMessageId: "V1",
    });
    store.ledger.register({
      messageId: "F1",
      chatJid: "c",
      purpose: "transcript_echo",
      runId: null,
      sourceMessageId: "V2",
    });
    clock.advance(60_000);
    store.ledger.register({
      messageId: "E3",
      chatJid: "c",
      purpose: "transcript_echo",
      runId: null,
      sourceMessageId: "V1",
    });

    const siblings = store.conversation.outboundSiblings("c", "E2", 2_000).map((s) => s.messageId);

    expect(siblings).toEqual(["E1", "E2"]);
    expect(store.conversation.outbound("c", "E2")).toMatchObject({
      purpose: "transcript_echo",
      sourceMessageId: "V1",
    });
  });

  it("Given parts with no voice note, When the siblings are asked, Then only outputs of the same purpose and run registered within the window come back", () => {
    const { store, clock } = memoryStore();
    store.ledger.register({ messageId: "OLD", chatJid: "c", purpose: "reply", runId: "r1" });
    clock.advance(5_000);
    store.ledger.register({ messageId: "P1", chatJid: "c", purpose: "reply", runId: "r1" });
    clock.advance(1);
    store.ledger.register({ messageId: "P2", chatJid: "c", purpose: "reply", runId: "r1" });
    store.ledger.register({ messageId: "N", chatJid: "c", purpose: "notice", runId: "r1" });
    store.ledger.register({ messageId: "R2", chatJid: "c", purpose: "reply", runId: "r2" });
    store.ledger.register({ messageId: "E", chatJid: "c", purpose: "transcript_echo", runId: null });
    store.ledger.register({ messageId: "E2", chatJid: "c", purpose: "transcript_echo", runId: null });

    expect(store.conversation.outboundSiblings("c", "P2", 2_000).map((s) => s.messageId)).toEqual([
      "P1",
      "P2",
    ]);
    expect(store.conversation.outboundSiblings("c", "E", 2_000).map((s) => s.messageId)).toEqual(["E", "E2"]);
    expect(store.conversation.outboundSiblings("c", "NOPE", 2_000)).toEqual([]);
  });

  it("Given a run that touched a session, When its recorded name is asked, Then the name comes back, and an unknown pair is null", () => {
    const { store } = memoryStore();
    store.conversation.addTarget({
      at: 1,
      runId: "r1",
      sessionId: "s1",
      name: "MCP for WhatsApp Web",
      kind: "inbox",
      how: "named",
    });

    expect(store.conversation.targetNameOfRun("r1", "s1")).toBe("MCP for WhatsApp Web");
    expect(store.conversation.targetNameOfRun("r1", "s2")).toBeNull();
  });
});
