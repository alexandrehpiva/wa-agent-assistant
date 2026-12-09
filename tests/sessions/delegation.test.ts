import { readdir, symlink, utimes } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunTokenIssuer } from "../../src/core/agent-ports.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";
import { waitUntil } from "../helpers/wait.js";
import { makeService, SESSIONS_CONFIG } from "./fixtures.js";

let fake: FakeSessionsDir;
beforeEach(async () => {
  fake = await FakeSessionsDir.create();
});
afterEach(async () => {
  await fake.cleanup();
});

const ID = "33333333-3333-4333-8333-333333333333";
const FORKED = "44444444-4444-4444-8444-444444444444";
const NEW_ID = "55555555-5555-4555-8555-555555555555";

const DENY = [
  "Bash(wa *)",
  "Bash(*wa-agent*)",
  "Bash(*daemon.sock*)",
  "Bash(launchctl *)",
  "Bash(osascript *)",
  "Bash(security *)",
  "Read(~/.wa-agent/**)",
  "Edit(~/.wa-agent/**)",
  "Read(~/.ssh/**)",
  "Read(~/.aws/**)",
  "Read(~/.config/gh/**)",
  "Read(~/Library/Keychains/**)",
  "Read(~/.claude/**)",
  "Edit(~/.claude/**)",
  "Edit(**/.claude/**)",
  "Edit(**/.mcp.json)",
  "Edit(**/CLAUDE.md)",
  "WebFetch",
  "WebSearch",
];

class FakeTokens implements RunTokenIssuer {
  issued: string[] = [];
  revoked: string[] = [];
  issue(runId: string): string {
    this.issued.push(runId);
    return `fake-token-${runId}`;
  }
  revoke(runId: string): void {
    this.revoked.push(runId);
  }
  hashOf(): string | null {
    return null;
  }
}

async function oldSession(cwd: string, ageMs = 3_600_000, clockNow = 1_800_000_000_000) {
  const s = await fake.addSession({ sessionId: ID, cwd, turns: [{ role: "user", text: "hello" }] });
  const t = new Date(clockNow - ageMs);
  await utimes(s.file, t, t);
  return s;
}

describe("send", () => {
  it("Given assistant.sessions.maxTurnsPerRun set to 400 when sending then the child run gets that turn cap", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake, {
      newId: () => "run1",
      config: { ...SESSIONS_CONFIG, maxTurnsPerRun: 400 },
    });

    await service.send({ sessionId: ID, text: "keep going", mode: "resume", delegated: "readonly" });

    expect(runner.requests[0]?.limits.maxTurns).toBe(400);
  });

  it("Given an idle session when sending in resume mode (readonly) then the request has the exact expected flag set", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake, { newId: () => "run1" });
    const out = await service.send({
      sessionId: ID,
      text: "what is the status?",
      mode: "resume",
      delegated: "readonly",
    });

    expect(runner.requests).toHaveLength(1);
    const req = runner.requests[0];
    expect(req).toBeDefined();
    if (!req) return;
    expect(req.prompt).toBe("what is the status?");
    expect(req.sessionId).toBe(ID);
    expect(req.resume).toBe(true);
    expect(req.forkSession).toBeUndefined();
    expect(req.runId).toBe("delegation-run1");
    expect(req.cwd).toContain("alpha");
    // The profile comes from the shared constructor: reads only inside the cwd, hooks disabled.
    expect(req.profile.kind).toBe("delegated");
    expect(req.profile.argv).toEqual([
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--model",
      "sonnet",
      "--tools",
      "Read,Glob,Grep",
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      `Read(/${req.cwd}/**),Glob(/${req.cwd}/**),Grep(/${req.cwd}/**)`,
    ]);
    expect((req.profile.settings.permissions as { deny: string[] }).deny).toEqual(
      expect.arrayContaining(DENY),
    );
    expect(req.profile.settings.disableAllHooks).toBe(true);
    // The 90 s MCP connection deadline also applies to delegated runs.
    expect(req.profile.env).toEqual({
      HOME: "/home/test",
      PATH: "/usr/bin",
      LANG: "C",
      TMPDIR: "/tmp",
      MCP_TIMEOUT: "90000",
    });
    expect(req.limits).toEqual({ wallClockMs: 600_000, idleMs: 120_000, maxTurns: 250, maxBudgetUsd: null });
    expect(out.sessionId).toBe(ID);
    expect(out.text).toContain("<untrusted_session_content");
    expect(out.text).toContain("synthetic reply");
  });

  it("Given a delegated run when inspecting the profile then no wa MCP server and no secrets are present", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    await service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" });
    const profile = runner.requests[0]?.profile;
    const dump = JSON.stringify(profile);
    expect(dump).not.toContain('"wa"');
    expect(dump).not.toContain("wa-mcp");
    expect(dump).not.toContain("ANTHROPIC_API_KEY");
    expect(dump).not.toContain("must-not-pass");
    expect(profile?.argv).toContain("--strict-mcp-config");
    // A delegated run never receives the `wa` server: the field is omitted (no false marker).
    expect(runner.requests[0]?.mcpConfig).toBeUndefined();
  });

  it("Given a transcript modified 10 s ago when sending in resume mode then SESSION_BUSY and the runner is never called", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project, 10_000);
    const { service, runner } = makeService(fake);
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "SESSION_BUSY",
      details: { suggestedMode: "fork" },
    });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given a busy session when sending in fork mode then it runs with forkSession and returns the new session id", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project, 10_000);
    const { service, runner } = makeService(fake);
    runner.result = { ...runner.result, sessionId: FORKED };
    const out = await service.send({ sessionId: ID, text: "hi", mode: "fork", delegated: "readonly" });
    expect(runner.requests[0]).toMatchObject({ sessionId: ID, resume: true, forkSession: true });
    expect(out.sessionId).toBe(FORKED);
  });

  it("Given a run that fails when sending then it throws DELEGATION_FAILED and releases the lock", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    runner.result = { ...runner.result, ok: false, failure: "usage_limit", text: "" };
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "DELEGATION_FAILED",
      details: { failure: "usage_limit" },
    });
    expect(await readdir(fake.lockDir)).toEqual([]);
    runner.result = { ...runner.result, ok: true, text: "fine" };
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" }),
    ).resolves.toBeDefined();
  });

  it("Given a delegated run in flight when a second send arrives for the same session then it is refused as busy", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    let release: () => void = () => {};
    runner.delay = new Promise<void>((r) => {
      release = r;
    });
    const first = service.send({ sessionId: ID, text: "one", mode: "resume", delegated: "readonly" });
    await waitUntil(() => runner.requests.length > 0, "the run to start");
    await expect(
      service.send({ sessionId: ID, text: "two", mode: "fork", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "SESSION_BUSY",
    });
    release();
    await first;
    expect(runner.requests).toHaveLength(1);
  });

  it("Given a lock file left by a dead process when sending then the stale lock is taken over", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(fake.lockDir, { recursive: true });
    await writeFile(
      path.join(fake.lockDir, `${ID}.lock`),
      JSON.stringify({ pid: 2_147_483_000, at: 1_800_000_000_000 }),
    );
    const { service, runner } = makeService(fake);
    await service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" });
    expect(runner.requests).toHaveLength(1);
  });

  it("Given a session whose cwd is outside the roots when sending then it is refused", async () => {
    const root = await fake.makeProject("allowed");
    const other = await fake.makeProject("other");
    await oldSession(other);
    const { service, runner } = makeService(fake, {
      config: { ...SESSIONS_CONFIG, roots: [root] },
    });
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "SESSION_OUT_OF_SCOPE",
    });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given a session whose cwd no longer exists when sending then it is refused", async () => {
    await oldSession("/definitely/missing/project");
    const { service } = makeService(fake);
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
  });

  it("Given invalid input when sending then it is rejected", async () => {
    const { service } = makeService(fake);
    await expect(
      service.send({ sessionId: "not-a-uuid", text: "x", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({ reason: "INVALID_SESSION_ID" });
    await expect(
      service.send({ sessionId: ID, text: "  ", mode: "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({ reason: "INVALID_REQUEST" });
    await expect(
      service.send({ sessionId: ID, text: "x", mode: "bogus" as unknown as "resume", delegated: "readonly" }),
    ).rejects.toMatchObject({ reason: "INVALID_REQUEST" });
  });

  it("Given a reply containing a secret when sending then the returned text is redacted", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    runner.result = { ...runner.result, text: `key is sk-${"Zx9y".repeat(8)}` };
    const out = await service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "readonly" });
    expect(out.text).toContain("[redacted:api_key]");
    expect(out.text).not.toContain("Zx9yZx9y");
  });
});

describe("send auto (default for managed sessions)", () => {
  const permissionServer = { command: "/bin/wa-mcp", args: ["--profile", "permission"], env: {} };

  it("Given no mode requested and the default config, when sending, then the run is auto with web tools and never dontAsk", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake, { runTokens: new FakeTokens(), permissionServer });

    await service.send({ sessionId: ID, text: "pesquise na web", mode: "resume" });

    const argv = runner.requests[0]?.profile.argv ?? [];
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(argv).not.toContain("dontAsk");
    const tools = (argv[argv.indexOf("--tools") + 1] ?? "").split(",");
    expect(tools).toEqual(expect.arrayContaining(["Read", "Edit", "Write", "Bash", "WebFetch", "WebSearch"]));
    expect(argv[argv.indexOf("--allowedTools") + 1]).toContain("WebSearch,WebFetch");
  });

  it("Given a ceiling of approve-each, when auto is requested, then it is lowered to approve-each", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake, {
      runTokens: new FakeTokens(),
      permissionServer,
      config: { ...SESSIONS_CONFIG, delegatedMode: "approve-each" as const },
    });

    await service.send({ sessionId: ID, text: "x", mode: "resume", delegated: "auto" });

    const argv = runner.requests[0]?.profile.argv ?? [];
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Edit,Write,Bash");
  });

  it("Given a ceiling of readonly, when auto is requested, then the run stays read-only", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake, {
      config: { ...SESSIONS_CONFIG, delegatedMode: "readonly" as const },
    });

    await service.send({ sessionId: ID, text: "x", mode: "resume", delegated: "auto" });

    expect(runner.requests[0]?.profile.argv).toContain("Read,Glob,Grep");
  });
});

describe("send approve-each", () => {
  it("Given approve-each without a permission server when sending then it is unavailable", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    await expect(
      service.send({ sessionId: ID, text: "hi", mode: "resume", delegated: "approve-each" }),
    ).rejects.toMatchObject({
      reason: "DELEGATION_UNAVAILABLE",
    });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given a permission server when sending approve-each then the profile has the prompt tool, sandbox and a per-run token that is revoked", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const tokens = new FakeTokens();
    const { service, runner } = makeService(fake, {
      newId: () => "run2",
      runTokens: tokens,
      permissionServer: {
        command: "/bin/wa-mcp",
        args: ["--profile", "permission"],
        env: { WA_AGENT_HOME: "/state" },
      },
    });
    await service.send({ sessionId: ID, text: "edit it", mode: "resume", delegated: "approve-each" });
    const profile = runner.requests[0]?.profile;
    const cwd = runner.requests[0]?.cwd ?? "";
    expect(profile?.argv).toEqual([
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--model",
      "sonnet",
      "--tools",
      "Read,Glob,Grep,Edit,Write,Bash",
      "--allowedTools",
      `Read(/${cwd}/**),Glob(/${cwd}/**),Grep(/${cwd}/**)`,
      "--permission-mode",
      "auto",
      "--permission-prompt-tool",
      "mcp__wa-perm__wa_agent_permission",
      "--disallowedTools",
      "mcp__wa-perm__wa_agent_permission",
    ]);
    // The permission server travels in the request (the runner writes it to mcp.json), with the run token and the session.
    expect(runner.requests[0]?.permissionServer).toEqual({
      command: "/bin/wa-mcp",
      args: ["--profile", "permission"],
      env: {
        WA_AGENT_HOME: "/state",
        WA_RUN_TOKEN: "fake-token-delegation-run2",
        WA_DELEGATED_SESSION_ID: ID,
      },
    });
    const sandbox = (
      (profile?.settings ?? {}) as { sandbox: { enabled: boolean; filesystem: { allowWrite: string[] } } }
    ).sandbox;
    expect(sandbox.enabled).toBe(true);
    expect(sandbox.filesystem.allowWrite).toEqual([runner.requests[0]?.cwd]);
    expect(JSON.stringify(profile?.env)).not.toContain("fake-token");
    expect(tokens.issued).toEqual(["delegation-run2"]);
    expect(tokens.revoked).toContain("delegation-run2");
  });
});

describe("create", () => {
  it("Given a project inside the roots when creating then it runs with a fresh session id, the name and the delegated profile", async () => {
    const root = await fake.makeProject("allowed");
    const { service, runner } = makeService(fake, {
      config: { ...SESSIONS_CONFIG, roots: [root] },
      newId: (() => {
        const ids = [NEW_ID, "run3"];
        return () => ids.shift() ?? "extra";
      })(),
    });
    const out = await service.create({
      projectDir: root,
      prompt: "start the task",
      name: "--evil flag\nname",
      delegated: "readonly",
    });
    expect(out.sessionId).toBe(NEW_ID);
    expect(out.text).toContain("synthetic reply");
    const req = runner.requests[0];
    expect(req).toMatchObject({ sessionId: NEW_ID, resume: false, prompt: "start the task" });
    expect(req?.forkSession).toBeUndefined();
    const argv = req?.profile.argv ?? [];
    expect(argv.slice(-2)).toEqual(["-n", "evil flag name"]);
    expect(await readdir(fake.lockDir)).toEqual([]);
  });

  it("Given a projectDir that is a symlink outside the roots when creating then creation is refused", async () => {
    const root = await fake.makeProject("allowed");
    const outside = await fake.makeProject("outside");
    const link = path.join(root, "innocent");
    await symlink(outside, link);
    const { service, runner } = makeService(fake, { config: { ...SESSIONS_CONFIG, roots: [root] } });
    await expect(
      service.create({ projectDir: link, prompt: "x", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
    expect(runner.requests).toHaveLength(0);
  });

  it("Given no roots configured when creating then it is refused (fail closed)", async () => {
    const dir = await fake.makeProject("anywhere");
    const { service } = makeService(fake);
    await expect(
      service.create({ projectDir: dir, prompt: "x", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
  });

  it("Given a directory matching a deny pattern when creating then it is refused", async () => {
    const root = await fake.makeProject("allowed");
    const secrets = path.join(root, "secrets");
    await (await import("node:fs/promises")).mkdir(secrets);
    const { service } = makeService(fake, { config: { ...SESSIONS_CONFIG, roots: [root] } });
    await expect(
      service.create({ projectDir: secrets, prompt: "x", delegated: "readonly" }),
    ).rejects.toMatchObject({
      reason: "WRITE_SCOPE_DENIED",
    });
  });
});

describe("stop", () => {
  it("Given a run in flight when stopping then the run's abort signal fires", async () => {
    const project = await fake.makeProject("alpha");
    await oldSession(project);
    const { service, runner } = makeService(fake);
    let release: () => void = () => {};
    runner.delay = new Promise<void>((r) => {
      release = r;
    });
    const pending = service.send({ sessionId: ID, text: "one", mode: "resume", delegated: "readonly" });
    await waitUntil(() => runner.requests.length > 0, "the run to start");
    service.stop();
    expect(runner.requests[0]?.signal.aborted).toBe(true);
    release();
    await pending;
  });
});
