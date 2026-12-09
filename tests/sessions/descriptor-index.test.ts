import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import { bindSessions, createSessionsDescriptor, sessionsModule } from "../../src/sessions/descriptor.js";
import {
  applySessionsSchema,
  SqliteDelegationLog,
  SqliteSessionIndexStore,
} from "../../src/sessions/index-store.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";
import { makeService } from "./fixtures.js";

let fake: FakeSessionsDir;
beforeEach(async () => {
  fake = await FakeSessionsDir.create();
});
afterEach(async () => {
  bindSessions(null);
  await fake.cleanup();
});

const ID = "66666666-6666-4666-8666-666666666666";
const ctx = (actor: ModuleRpcContext["actor"], runId: string | null): ModuleRpcContext => ({ actor, runId });

describe("sqlite index store", () => {
  it("Given the sessions schema when the service indexes then rows persist, update by mtime and disappear with the file", async () => {
    const db = new DatabaseSync(":memory:");
    applySessionsSchema(db);
    applySessionsSchema(db);
    const store = new SqliteSessionIndexStore(db);
    const a = await fake.addSession({
      sessionId: ID,
      cwd: "/work/alpha",
      turns: [{ role: "user", text: "first prompt" }],
      aiTitle: "T1",
    });
    const { service } = makeService(fake, { index: store });
    await service.list();
    const rows = db.prepare("SELECT session_id, cwd, kind, hidden, ai_title FROM session_index").all();
    expect(rows).toEqual([
      { session_id: ID, cwd: "/work/alpha", kind: "interactive", hidden: 0, ai_title: "T1" },
    ]);

    await fake.append(a.file, [
      { type: "user", cwd: "/work/alpha", message: { role: "user", content: "newer prompt" } },
    ]);
    await service.list();
    expect(store.all()[0]?.lastPrompt).toContain("newer prompt");

    const { rm } = await import("node:fs/promises");
    await rm(a.file);
    expect(await service.list()).toEqual([]);
    expect(store.all()).toEqual([]);
  });

  it("Given the delegation log when a run starts and finishes then the row is completed", () => {
    const db = new DatabaseSync(":memory:");
    applySessionsSchema(db);
    const log = new SqliteDelegationLog(db);
    log.start({
      id: "d1",
      kind: "send",
      targetSessionId: ID,
      mode: "fork",
      delegated: "readonly",
      runId: "d1",
      startedAt: 10,
    });
    log.finish("d1", { endedAt: 20, status: "ok", costUsd: 0.5 });
    expect(db.prepare("SELECT status, ended_at, cost_usd, mode FROM delegations").all()).toEqual([
      { status: "ok", ended_at: 20, cost_usd: 0.5, mode: "fork" },
    ]);
  });
});

describe("sessions descriptor", () => {
  it("Given the module when inspecting routes then each has an explicit actor list that excludes generic mcp clients", () => {
    expect(sessionsModule.name).toBe("sessions");
    expect(Object.keys(sessionsModule.rpcRoutes).sort()).toEqual([
      "sessionsCancel",
      "sessionsContinue",
      "sessionsCreate",
      "sessionsDelegation",
      "sessionsDelete",
      "sessionsList",
      "sessionsRead",
      "sessionsSearch",
      "sessionsSend",
      "sessionsStatus",
    ]);
    for (const route of Object.values(sessionsModule.rpcRoutes)) {
      expect(route.actors).toEqual(["cli", "assistant"]);
    }
    for (const tool of sessionsModule.mcpTools) {
      expect(sessionsModule.rpcRoutes[tool.rpcMethod]).toBeDefined();
      expect(tool.profiles).toEqual(["assistant"]);
    }
  });

  it("Given the service is not bound when calling a route then it fails with UNSUPPORTED", async () => {
    await expect(sessionsModule.rpcRoutes.sessionsList?.call({}, ctx("cli", null))).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("Given an assistant read when calling routes then the run is marked tainted; a cli call is not", async () => {
    await fake.addSession({ sessionId: ID, cwd: "/work/alpha", turns: [{ role: "user", text: "taint me" }] });
    const { service } = makeService(fake);
    const tainted: string[] = [];
    const descriptor = createSessionsDescriptor({
      service: () => service,
      markTainted: (r) => tainted.push(r),
    });
    await descriptor.rpcRoutes.sessionsRead?.call({ sessionId: ID }, ctx("assistant", "run-9"));
    await descriptor.rpcRoutes.sessionsRead?.call({ sessionId: ID }, ctx("cli", null));
    await descriptor.rpcRoutes.sessionsSearch?.call({ query: "taint" }, ctx("assistant", "run-10"));
    expect(tainted).toEqual(["run-9", "run-10"]);
  });

  it("Given unknown or malformed fields when calling a route then the schema rejects them", () => {
    const route = sessionsModule.rpcRoutes.sessionsSend;
    expect(
      route?.schema.safeParse({ sessionId: ID, text: "x", mode: "resume", delegated: "readonly", extra: 1 })
        .success,
    ).toBe(false);
    expect(
      route?.schema.safeParse({ sessionId: ID, text: "x", mode: "overwrite", delegated: "readonly" }).success,
    ).toBe(false);
    expect(
      route?.schema.safeParse({ sessionId: ID, text: "x", mode: "fork", delegated: "readonly" }).success,
    ).toBe(true);
  });
});
