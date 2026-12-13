/**
 * Measurement of the panel duty in the assistant (ADR 0007, spec section 9): `panelWriteCalls` per turn in the run
 * record, its migration, and the RPC `agentTurnStats` the panel reads (no text, command-line actor only).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PANEL_TOOLS } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { agentModule, createAgentModule } from "../../src/agent/index.js";
import { countPanelWriteCalls, isPanelWriteTool } from "../../src/agent/panel-duty.js";
import {
  buildAgentMigrations,
  ensurePanelWriteCallsColumn,
  type ModuleMigration,
  panelWriteCallsMigration,
  SqliteAgentStore,
} from "../../src/agent/store/index.js";
import type { SqlDatabase } from "../../src/core/sql.js";
import { runMigrations } from "../../src/store/migrations.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { candidate, createHarness } from "./pipeline/helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const wa = (tool: string) => `mcp__wa__${tool}`;
const call = (id: string, name: string) => ({ type: "tool_use", toolUseId: id, name, input: {} }) as const;

describe("which tools count as a panel write (the contract table decides)", () => {
  it("Given every tool of the contract table, when it is classified, then reads do not count and writes and controls do", () => {
    for (const tool of PANEL_TOOLS) {
      expect(isPanelWriteTool(wa(tool.mcp)), tool.mcp).toBe(tool.kind !== "read");
      expect(isPanelWriteTool(tool.mcp), `${tool.mcp} without prefix`).toBe(tool.kind !== "read");
    }
  });

  it("Given tools that only look like panel tools, when they are classified, then they do not count", () => {
    expect(isPanelWriteTool(wa("wa_send_text"))).toBe(false);
    expect(isPanelWriteTool(wa("wa_panel_unknown_tool"))).toBe(false);
    expect(isPanelWriteTool("Bash")).toBe(false);
  });

  it("Given a mix of calls, when they are counted, then only the panel write and control calls are", () => {
    const calls = [
      { name: wa("wa_panel_subjects") },
      { name: wa("wa_panel_resolve") },
      { name: wa("wa_panel_batch") },
      { name: wa("wa_panel_batch") },
      { name: wa("wa_panel_propose") },
      { name: wa("wa_memory_add") },
    ];

    expect(countPanelWriteCalls(calls)).toBe(4);
    expect(countPanelWriteCalls([])).toBe(0);
  });
});

describe("panelWriteCalls in the turn record", () => {
  it("Given a turn that calls panel write tools and a read tool, when it ends, then the run records the number of write and control calls", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [
        call("t1", wa("wa_panel_subjects")),
        call("t2", wa("wa_panel_post")),
        call("t3", wa("wa_panel_resolve")),
        call("t4", wa("wa_panel_batch")),
      ],
    });

    await h.send(candidate({ text: "Ana confirmou o orçamento" }));
    await h.drain();

    expect(h.store.runs.list(1)[0]?.panelWriteCalls).toBe(3);
  });

  it("Given a turn that calls no panel tool, when it ends, then the run records zero", async () => {
    const h = createHarness();

    await h.send(candidate({ text: "bom dia" }));
    await h.drain();

    expect(h.store.runs.list(1)[0]?.panelWriteCalls).toBe(0);
  });

  it("Given a panel write that the panel refused, when the turn ends, then the attempt still counts", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [
        call("t1", wa("wa_panel_subject_move")),
        { type: "tool_result", toolUseId: "t1", isError: true, content: "locked" } as never,
      ],
    });

    await h.send(candidate({ text: "move o assunto" }));
    await h.drain();

    expect(h.store.runs.list(1)[0]?.panelWriteCalls).toBe(1);
  });
});

describe("migration of the run record", () => {
  const EXTRA_TABLE: ModuleMigration = { name: "x", up: (db) => db.exec("CREATE TABLE x_table (id TEXT)") };

  function tempPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "wa-agent-duty-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "agent.sqlite");
  }
  const columnsOf = (db: SqlDatabase, table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const versionOf = (db: SqlDatabase): number =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

  it("Given an existing database with runs, when it is opened with the new step last, then it gets the next version, the column, and old runs read zero", () => {
    const path = tempPath();
    const before = new DatabaseSync(path);
    const older = buildAgentMigrations([], [EXTRA_TABLE]);
    expect(runMigrations(before, older)).toBe(older.length);
    before.exec(`INSERT INTO agent_runs (run_id, trigger_kind, inbox_ids_json, started_at, status)
                 VALUES ('R_old', 'phone', '[]', 1000, 'ok')`);
    const previousVersion = versionOf(before);
    expect(columnsOf(before, "agent_runs")).not.toContain("panel_write_calls");
    before.close();

    const store = new SqliteAgentStore({
      path,
      clock: new FakeClock(),
      laterMigrations: [EXTRA_TABLE, panelWriteCallsMigration],
    });
    cleanups.push(() => store.close());

    expect(versionOf(store.db)).toBe(previousVersion + 1);
    expect(columnsOf(store.db, "agent_runs")).toContain("panel_write_calls");
    expect(store.runs.get("R_old")?.panelWriteCalls).toBe(0);
  });

  it("Given a database that already has the column, when the step runs again, then nothing changes and nothing throws", () => {
    const path = tempPath();
    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    ensurePanelWriteCallsColumn(store.db);
    ensurePanelWriteCallsColumn(store.db);

    expect(columnsOf(store.db, "agent_runs").filter((c) => c === "panel_write_calls")).toHaveLength(1);
  });

  it("Given a step after this one that fails, when the database is opened, then the transaction of the failing step leaves the version at the last good one", () => {
    const path = tempPath();
    const boom: ModuleMigration = {
      name: "boom",
      up: () => {
        throw new Error("boom");
      },
    };
    const first = new SqliteAgentStore({
      path,
      clock: new FakeClock(),
      laterMigrations: [EXTRA_TABLE, panelWriteCallsMigration],
    });
    const good = versionOf(first.db);
    first.close();

    expect(
      () =>
        new SqliteAgentStore({
          path,
          clock: new FakeClock(),
          laterMigrations: [EXTRA_TABLE, panelWriteCallsMigration, boom],
        }),
    ).toThrow("boom");

    const check = new DatabaseSync(path);
    expect(versionOf(check)).toBe(good);
    expect(columnsOf(check, "agent_runs")).toContain("panel_write_calls");
    check.close();
  });
});

describe("RPC agentTurnStats", () => {
  function storeWithRuns() {
    const store = new SqliteAgentStore({ path: ":memory:", clock: new FakeClock() });
    cleanups.push(() => store.close());
    const insert = (
      runId: string,
      over: { trigger?: string; startedAt: number; endedAt: number | null; status?: string; calls?: number },
    ) => {
      store.runs.insert({
        runId,
        triggerKind: (over.trigger ?? "phone") as never,
        inboxIds: [],
        startedAt: over.startedAt,
        endedAt: over.endedAt,
        status: (over.status ?? "ok") as never,
        claudeSessionId: null,
        model: null,
        numTurns: null,
        costUsd: null,
        failure: null,
        tainted: false,
        delegatedSessionId: null,
      });
      if (over.calls !== undefined) store.runs.update(runId, { panelWriteCalls: over.calls });
    };
    return { store, insert };
  }

  it("Given runs in and out of the interval, when the stats are read, then only the turns that ended inside come, with no text, oldest first", () => {
    const { store, insert } = storeWithRuns();
    insert("early", { startedAt: 900, endedAt: 950 });
    insert("a", { startedAt: 1000, endedAt: 1100, calls: 2 });
    insert("b", { startedAt: 1200, endedAt: 1300, trigger: "notify_wake", calls: 0 });
    insert("late", { startedAt: 2900, endedAt: 3100 });

    const { turns } = { turns: store.runs.turnStatsBetween(1000, 3000) };

    expect(turns).toEqual([
      { turnId: "a", at: 1100, channel: "phone", panelWriteCalls: 2 },
      { turnId: "b", at: 1300, channel: "notify_wake", panelWriteCalls: 0 },
    ]);
    for (const turn of turns)
      expect(Object.keys(turn).sort()).toEqual(["at", "channel", "panelWriteCalls", "turnId"]);
  });

  it("Given runs that are not turns of the owner's conversation or have not ended, when the stats are read, then they are left out", () => {
    const { store, insert } = storeWithRuns();
    insert("fix", { startedAt: 1000, endedAt: 1010, trigger: "transcript_fix" });
    insert("group", { startedAt: 1000, endedAt: 1010, trigger: "group_reply" });
    insert("card", { startedAt: 1000, endedAt: 1010, trigger: "card_reply" });
    insert("running", { startedAt: 1000, endedAt: null, status: "running" });
    insert("real", { startedAt: 1000, endedAt: 1010 });

    expect(store.runs.turnStatsBetween(0, 10_000).map((turn) => turn.turnId)).toEqual(["real"]);
  });

  it("Given the module, when the route is inspected, then only the command-line actor may call it and the input is the contract's", async () => {
    const route = agentModule.rpcRoutes.agentTurnStats;
    expect(route?.actors).toEqual(["cli"]);
    expect(route?.schema.safeParse({ since: 0, until: 10 }).success).toBe(true);
    expect(route?.schema.safeParse({ since: 0 }).success).toBe(false);
    expect(route?.schema.safeParse({ since: 0, until: 10, text: "x" }).success).toBe(false);

    const module = createAgentModule(
      () =>
        ({
          agentTurnStats: async (input: { since: number; until: number }) => ({
            turns: [{ turnId: "t", at: input.since, channel: "phone", panelWriteCalls: 1 }],
          }),
        }) as never,
    );
    const answer = await module.rpcRoutes.agentTurnStats?.call({ since: 5, until: 9 }, {
      actor: "cli",
    } as never);
    expect(answer).toEqual({ turns: [{ turnId: "t", at: 5, channel: "phone", panelWriteCalls: 1 }] });
  });
});
