/**
 * Sessions the assistant creates for the owner are ordinary sessions (visible, addressable by name and id), run in
 * the sessions work folder (never in the assistant folder), get no twin with the same name, and sessions already
 * created in the assistant folder before the fix show up again through the registry of `create` delegations.
 */
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import { prepareWorkDir } from "../../src/inbox/work-dir.js";
import { normalizeSessionName } from "../../src/sessions/delegation.js";
import { createSessionsDescriptor, EXISTING_SESSION_NOTE } from "../../src/sessions/descriptor.js";
import {
  type DelegationEntry,
  MemoryDelegationStore,
  MemorySessionIndexStore,
} from "../../src/sessions/index-store.js";
import { SessionScope } from "../../src/sessions/scope.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";
import { makeService, SESSIONS_CONFIG } from "./fixtures.js";

const CREATED = "19e9d68c-1beb-45f3-a5bd-915e23f02ad1";
const OWN_RUN = "6a0a3058-59b9-478a-b536-c36863f038e4";
const NEW_ID = "55555555-5555-4555-8555-555555555555";
const ctx = (runId: string): ModuleRpcContext => ({ actor: "assistant", runId });

let fake: FakeSessionsDir;
let workspace: string;
let workDir: string;
let root: string;
beforeEach(async () => {
  fake = await FakeSessionsDir.create();
  workspace = await fake.makeProject("state/assistant/workspace");
  workDir = await fake.makeProject("Notes Vault/Work");
  root = await fake.makeProject("projects");
});
afterEach(async () => {
  await fake.cleanup();
});

function createRow(sessionId: string): DelegationEntry {
  return {
    id: `delegation-${sessionId.slice(0, 8)}`,
    kind: "create",
    targetSessionId: sessionId,
    mode: "new",
    delegated: "auto",
    runId: `delegation-${sessionId.slice(0, 8)}`,
    state: "completed",
    failureClass: null,
    liveOverride: false,
    idemKey: null,
    pid: null,
    pidStarted: null,
    queuedAt: 1,
    startedAt: 1,
    endedAt: 2,
    resultText: null,
    resultRelayedAt: 1,
    costUsd: null,
    unlocked: false,
    unlockId: null,
  };
}

function service(over: Parameters<typeof makeService>[1] = {}) {
  return makeService(fake, {
    config: { ...SESSIONS_CONFIG, roots: [root, workspace], delegatedMode: "readonly" as const },
    assistantCwds: [workspace],
    assistantSessionIds: () => [OWN_RUN],
    workDir,
    newId: (() => {
      let n = 0;
      return () => (n++ === 0 ? NEW_ID : `extra-${n}`);
    })(),
    ...over,
  });
}

describe("visibility of sessions created by the assistant", () => {
  it("Given a session in the assistant workspace that a create delegation opened and one of the assistant's own runs, when listing, then the created one is visible and readable and the assistant's run stays hidden", async () => {
    await fake.addSession({
      sessionId: CREATED,
      cwd: workspace,
      customTitle: "Café research up to 1400",
      turns: [{ role: "user", text: "research" }],
    });
    await fake.addSession({ sessionId: OWN_RUN, cwd: workspace, turns: [{ role: "user", text: "turn" }] });
    const store = new MemoryDelegationStore();
    store.insert(createRow(CREATED));
    const { service: s } = service({ delegations: store });
    const list = await s.list();
    expect(list.map((x) => x.sessionId)).toEqual([CREATED]);
    expect(list[0]?.kind).not.toBe("assistant");
    await expect(s.read({ sessionId: CREATED })).resolves.toBeTruthy();
    await expect(s.read({ sessionId: OWN_RUN })).rejects.toMatchObject({ reason: "SESSION_NOT_FOUND" });
  });

  it("Given the index already holds the created session as hidden (before this version), when the catalog refreshes with the registry, then it is reclassified as visible without the file changing", async () => {
    await fake.addSession({
      sessionId: CREATED,
      cwd: workspace,
      customTitle: "Café research up to 1400",
      turns: [{ role: "user", text: "research" }],
    });
    const index = new MemorySessionIndexStore();
    // Before: with no registry, the session in the assistant folder is indexed as hidden.
    const before = service({ index });
    expect(await before.service.list()).toEqual([]);
    expect(index.all().find((r) => r.sessionId === CREATED)?.hidden).toBe(true);
    // After: the same index, now with the `create` row in the delegation registry.
    const store = new MemoryDelegationStore();
    store.insert(createRow(CREATED));
    const after = service({ index, delegations: store });
    expect((await after.service.list()).map((x) => x.sessionId)).toEqual([CREATED]);
    expect(index.all().find((r) => r.sessionId === CREATED)?.hidden).toBe(false);
  });
});

describe("folder of a created session", () => {
  it("Given no projectDir, when creating, then the session runs in the work folder after it is prepared", async () => {
    const prepared: string[] = [];
    const { service: s, runner } = service({
      prepareWorkDir: async (dir) => {
        prepared.push(dir);
      },
    });
    const out = await s.create({ prompt: "research prices", name: "Research", delegated: "readonly" });
    expect(out.sessionId).toBe(NEW_ID);
    expect(runner.requests[0]?.cwd).toBe(await realpath(workDir));
    expect(prepared).toEqual([workDir]);
  });

  it("Given projectDir is the assistant workspace (it is one of the roots), when creating, then the session is moved to the work folder and never runs in the workspace", async () => {
    const { service: s, runner } = service();
    await s.create({ projectDir: workspace, prompt: "research", delegated: "readonly" });
    expect(runner.requests[0]?.cwd).toBe(await realpath(workDir));
  });

  it("Given a project folder inside the roots, when creating, then the session runs there as before", async () => {
    const { service: s, runner } = service();
    await s.create({ projectDir: root, prompt: "trabalhe", delegated: "readonly" });
    expect(runner.requests[0]?.cwd).toBe(await realpath(root));
  });

  it("Given the work folder configured inside the assistant workspace, when creating, then it is refused and nothing runs", async () => {
    const inside = path.join(workspace, "jobs");
    await mkdir(inside);
    const { service: s, runner } = service({ workDir: inside });
    await expect(s.create({ prompt: "x", delegated: "readonly" })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given no work folder and no projectDir, when creating, then it asks for a projectDir", async () => {
    const { service: s } = service({ workDir: undefined });
    await expect(s.create({ prompt: "x", delegated: "readonly" })).rejects.toMatchObject({
      reason: "INVALID_REQUEST",
    });
  });

  it("Given a created session in the work folder outside the roots, when listing after it has a transcript, then it is visible", async () => {
    const { service: s } = service();
    await s.create({ prompt: "research", name: "New research", delegated: "readonly" });
    await fake.addSession({
      sessionId: NEW_ID,
      cwd: workDir,
      customTitle: "New research",
      turns: [{ role: "user", text: "research" }],
    });
    expect((await s.list()).map((x) => x.sessionId)).toContain(NEW_ID);
  });
});

describe("no twin session with the same name", () => {
  async function withExisting() {
    await fake.addSession({
      sessionId: CREATED,
      cwd: workspace,
      customTitle: "Café research up to 1400",
      turns: [{ role: "user", text: "research" }],
    });
    const store = new MemoryDelegationStore();
    store.insert(createRow(CREATED));
    return service({ delegations: store });
  }

  it("Given a visible session with the same name in other case and accents, when creating, then it is refused with SESSION_NAME_EXISTS and the existing id, and nothing runs", async () => {
    const { service: s, runner } = await withExisting();
    await expect(
      s.create({ prompt: "again", name: "CAFE research UP TO 1400", delegated: "readonly" }),
    ).rejects.toMatchObject({ reason: "SESSION_NAME_EXISTS", details: { sessionId: CREATED } });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given the owner asked for a separate session with the same name, when creating with allowSameName, then it is created", async () => {
    const { service: s, runner } = await withExisting();
    const out = await s.create({
      prompt: "another",
      name: "Café research up to 1400",
      allowSameName: true,
      delegated: "readonly",
    });
    expect(out.sessionId).toBe(NEW_ID);
    expect(runner.requests).toHaveLength(1);
  });

  it("Given the create route of the assistant, when the name exists, then it answers existing_session with the wrapped name and the fixed note, and no delegation starts", async () => {
    const t = await withExisting();
    const descriptor = createSessionsDescriptor({ service: () => t.service });
    const out = (await descriptor.rpcRoutes.sessionsCreate?.call(
      { prompt: "bring images", name: "Café research up to 1400" },
      ctx("run-1"),
    )) as Record<string, unknown>;
    expect(out).toMatchObject({
      accepted: false,
      created: false,
      status: "existing_session",
      sessionId: CREATED,
      note: EXISTING_SESSION_NOTE,
    });
    expect(String(out.sessionName)).toContain("<untrusted_session_content");
    await t.service.delegations.idle();
    expect(t.runner.requests).toHaveLength(0);
  });

  it("Given an asynchronous create still without a transcript, when a second create with the same name comes, then the first one is returned", async () => {
    const { service: s } = service();
    await s.delegations.accept({ kind: "create", sessionId: null, text: "research", name: "Research X" });
    await expect(
      s.delegations.accept({ kind: "create", sessionId: null, text: "something else", name: "research x" }),
    ).rejects.toMatchObject({ reason: "SESSION_NAME_EXISTS", details: { sessionId: NEW_ID } });
    await s.delegations.idle();
  });

  it("Given two names, when normalizing, then case, accents, punctuation and repeated spaces do not matter", () => {
    expect(normalizeSessionName("  Café  Research — up to 1.400! ")).toBe("cafe research up to 1 400");
    expect(normalizeSessionName("CAFE RESEARCH UP TO 1 400")).toBe("cafe research up to 1 400");
    expect(normalizeSessionName("Research A")).not.toBe(normalizeSessionName("Research B"));
  });
});

describe("work folder scope and preparation", () => {
  it("Given empty roots and a work folder, when checking scope, then the work folder is writable without making every other folder unreadable", async () => {
    const scope = new SessionScope({ roots: [], denyPatterns: [], workDirs: [workDir] });
    await expect(scope.resolveWriteDir(workDir, { requireRoots: true })).resolves.toBeTypeOf("string");
    await expect(scope.resolveWriteDir(root, { requireRoots: true })).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    expect(await scope.allowsRead("/anything/else")).toBe(true);
  });

  it("Given roots that do not hold the work folder, when checking scope, then the work folder is readable and writable and other folders are still refused", async () => {
    const scope = new SessionScope({ roots: [root], denyPatterns: [], workDirs: [workDir] });
    expect(await scope.allowsRead(workDir)).toBe(true);
    expect(await scope.allowsRead(path.join(workDir, "sub"))).toBe(true);
    expect(await scope.allowsRead(workspace)).toBe(false);
    await expect(scope.resolveWriteDir(workDir, { requireRoots: true })).resolves.toBeTypeOf("string");
  });

  it("Given the daemon's default folder, when preparing it twice, then it is created 0700 with the box hook once and kept as is the second time", async () => {
    const dir = path.join(fake.root, "state", "work-sessions");
    const hook = {
      hookScriptPath: "/opt/wa/hook-cli.js",
      spoolDir: "/state/inbox",
      keyPath: "/state/inbox.key",
    };
    expect(await prepareWorkDir({ dir, ownedByDaemon: true, hook })).toEqual({
      created: true,
      hookInstalled: true,
    });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const settings = await readFile(path.join(dir, ".claude", "settings.json"), "utf8");
    expect(settings).toContain("wa-inbox-hook");
    expect(settings).toContain("/opt/wa/hook-cli.js");
    expect(await prepareWorkDir({ dir, ownedByDaemon: true, hook })).toEqual({
      created: false,
      hookInstalled: false,
    });
  });

  it("Given a folder configured by the owner, when preparing it, then the daemon writes nothing there", async () => {
    await writeFile(path.join(workDir, "marker"), "x");
    const out = await prepareWorkDir({
      dir: workDir,
      ownedByDaemon: false,
      hook: { hookScriptPath: "/h", spoolDir: "/s", keyPath: "/k" },
    });
    expect(out).toEqual({ created: false, hookInstalled: false });
    await expect(stat(path.join(workDir, ".claude"))).rejects.toThrow();
  });
});
