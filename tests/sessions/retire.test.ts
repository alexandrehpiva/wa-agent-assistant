/**
 * The assistant removes from the list only the sessions it created, in the owner's turn, without deleting the
 * transcript. Everything uses fakes: no real process is ended and no transcript file is touched.
 */
import { stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApprovalSummary } from "../../src/agent/approvals/summary.js";
import { TIER_TABLE } from "../../src/agent/approvals/tiers.js";
import { applyBatch1Schema } from "../../src/agent/store/migrations.js";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import { createSessionsDescriptor, SESSIONS_MCP_TOOLS } from "../../src/sessions/descriptor.js";
import {
  type DelegationEntry,
  MemoryDelegationStore,
  SqliteSessionArchiveStore,
} from "../../src/sessions/index-store.js";
import type { LivenessSignals, RegistryVerdict } from "../../src/sessions/liveness.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";
import { makeService, SESSIONS_CONFIG } from "./fixtures.js";

const CREATED = "19e9d68c-1beb-45f3-a5bd-915e23f02ad1";
const OWNED = "28e9d68c-1beb-45f3-a5bd-915e23f02ad2";
const ctx = (runId: string): ModuleRpcContext => ({ actor: "assistant", runId });

let fake: FakeSessionsDir;
let root: string;
beforeEach(async () => {
  fake = await FakeSessionsDir.create();
  root = await fake.makeProject("projects");
});
afterEach(async () => {
  await fake.cleanup();
});

function row(
  sessionId: string,
  state: DelegationEntry["state"],
  kind: "create" | "send" = "create",
): DelegationEntry {
  return {
    id: `delegation-${sessionId.slice(0, 8)}-${kind}-${state}`,
    kind,
    targetSessionId: sessionId,
    mode: "new",
    delegated: "auto",
    runId: "r",
    state,
    failureClass: null,
    liveOverride: false,
    idemKey: null,
    pid: null,
    pidStarted: null,
    queuedAt: 1,
    startedAt: 1,
    endedAt: state === "completed" ? 2 : null,
    resultText: null,
    resultRelayedAt: null,
    costUsd: null,
    unlocked: false,
    unlockId: null,
  };
}

async function setup(opts: { registry?: RegistryVerdict; running?: boolean } = {}) {
  const created = await fake.addSession({
    sessionId: CREATED,
    cwd: root,
    customTitle: "Price research",
    turns: [{ role: "user", text: "research" }],
  });
  await fake.addSession({
    sessionId: OWNED,
    cwd: root,
    customTitle: "My session",
    turns: [{ role: "user", text: "my work" }],
  });
  const store = new MemoryDelegationStore();
  store.insert(row(CREATED, opts.running ? "started" : "completed"));
  const signals: LivenessSignals = {
    registry: async () => opts.registry ?? "none",
    activity: async () => null,
  };
  const made = makeService(fake, {
    config: { ...SESSIONS_CONFIG, roots: [root], delegatedMode: "readonly" as const },
    delegations: store,
    livenessSignals: signals,
  });
  const turns = new Set<string>(["owner-run"]);
  const descriptor = createSessionsDescriptor({
    service: () => made.service,
    isOwnerTurn: (runId) => turns.has(runId),
  });
  const call = (input: object, runId = "owner-run") =>
    descriptor.rpcRoutes.sessionsDelete?.call(input, ctx(runId)) as Promise<Record<string, unknown>>;
  return { ...made, created, store, descriptor, call };
}

describe("wa_sessions_delete", () => {
  it("Given an idle session the assistant created, When the owner asks in his turn, Then it leaves the list but the transcript stays on disk and can come back", async () => {
    const t = await setup();
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(CREATED);
    const out = await t.call({ sessionId: CREATED });
    expect(out).toMatchObject({ deleted: true, status: "retired", endedRuns: 0 });
    expect(String(out.sessionName)).toContain("Price research");
    expect((await t.service.list()).map((s) => s.sessionId)).not.toContain(CREATED);
    await expect(stat(t.created.file)).resolves.toBeTruthy();
    expect(t.service.restore(CREATED)).toBe(true);
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(CREATED);
  });

  it("Given a session the owner opened by hand, When asked to remove it, Then it is refused and stays listed", async () => {
    const t = await setup();
    const out = await t.call({ sessionId: OWNED });
    expect(out).toMatchObject({ deleted: false, status: "not_created_by_assistant" });
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(OWNED);
  });

  it("Given a run that is not the owner's turn, When the tool is called, Then nothing is done", async () => {
    const t = await setup();
    const out = await t.call({ sessionId: CREATED }, "group-or-session-run");
    expect(out).toMatchObject({ deleted: false, status: "not_owner_turn" });
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(CREATED);
  });

  it("Given no owner-turn check bound, When the assistant calls it, Then it fails closed", async () => {
    const t = await setup();
    const bare = createSessionsDescriptor({ service: () => t.service });
    const out = (await bare.rpcRoutes.sessionsDelete?.call(
      { sessionId: CREATED },
      ctx("owner-run"),
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ deleted: false, status: "not_owner_turn" });
  });

  it("Given a session with work in progress, When asked without confirmation, Then nothing happens; with confirmBusy it is retired", async () => {
    const t = await setup({ running: true });
    expect(t.service.peekRetire(CREATED)).toMatchObject({ busy: true, createdByAssistant: true });
    const first = await t.call({ sessionId: CREATED });
    expect(first).toMatchObject({ deleted: false, status: "busy_needs_confirmation" });
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(CREATED);
    const second = await t.call({ sessionId: CREATED, confirmBusy: true });
    expect(second).toMatchObject({ deleted: true, status: "retired" });
    expect((await t.service.list()).map((s) => s.sessionId)).not.toContain(CREATED);
  });

  it("Given the session is open on the owner's computer, When asked, Then the assistant does not close it and refuses", async () => {
    const t = await setup({ registry: "holder" });
    const out = await t.call({ sessionId: CREATED });
    expect(out).toMatchObject({ deleted: false, status: "open_elsewhere" });
    expect((await t.service.list()).map((s) => s.sessionId)).toContain(CREATED);
  });

  it("Given a session already removed, When asked again, Then it answers already_retired", async () => {
    const t = await setup();
    await t.call({ sessionId: CREATED });
    expect(await t.call({ sessionId: CREATED })).toMatchObject({ deleted: false, status: "already_retired" });
  });
});

describe("approval card of wa_sessions_delete", () => {
  const targets = { chat: null, toChat: null } as never;
  it("Given the daemon facts, When the card is built, Then it shows name, last activity and the work in progress", () => {
    const text = buildApprovalSummary({
      toolName: "mcp__wa__wa_sessions_delete",
      input: { sessionId: CREATED, confirmBusy: true },
      targets,
      launch: {
        mode: null,
        bypass: false,
        retire: {
          name: "Price research",
          lastActivity: "2026-12-07 09:30",
          busy: true,
          createdByAssistant: true,
        },
      },
    });
    expect(text).toContain("Price research");
    expect(text).toContain("2026-12-07 09:30");
    expect(text).toContain("work is in progress in it");
    expect(text).toContain("that work will be ended");
  });

  it("Given the tool table, When classified, Then deletion is T2 (card) and the tool is registered", () => {
    expect(TIER_TABLE.wa_sessions_delete?.tier).toBe("T2");
    expect(SESSIONS_MCP_TOOLS.map((tool) => tool.name)).toContain("wa_sessions_delete");
  });
});

describe("archived_sessions persistence", () => {
  it("Given the agent store schema, When a session is archived and restored, Then the sqlite store follows", () => {
    const db = new DatabaseSync(":memory:");
    applyBatch1Schema(db as never);
    const store = new SqliteSessionArchiveStore(db as never);
    store.add(CREATED, "Research", 5);
    expect(store.has(CREATED)).toBe(true);
    expect(store.all()).toEqual([{ sessionId: CREATED, archivedAt: 5, name: "Research" }]);
    expect(store.restore(CREATED)).toBe(true);
    expect(store.has(CREATED)).toBe(false);
  });
});
