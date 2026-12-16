import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpawnClaudeRunner, unavailableMcpServers } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile, buildDelegatedProfile } from "../../../src/agent/runner/launch-profile.js";
import type {
  ClaudeEvent,
  ClaudeRunRequest,
  LaunchProfile,
  TextDelta,
} from "../../../src/core/agent-ports.js";
import { ev, FakeClaudeProcess, type FakeScenario, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 7, maxBudgetUsd: 0.25 };
const WA_SERVER = {
  command: "/bin/wa-mcp",
  args: ["--profile", "assistant"],
  env: { WA_AGENT_RUN_TOKEN: "run-secret-token" },
};

let fake: FakeClaudeProcess;
let cwd: string;
let runtimeDir: string;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  cwd = mkdtempSync(join(tmpdir(), "runner-cwd-"));
  runtimeDir = mkdtempSync(join(tmpdir(), "runner-rt-"));
});
afterEach(() => {
  fake.cleanup();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(runtimeDir, { recursive: true, force: true });
});

function profile(parentEnv: NodeJS.ProcessEnv = {}): LaunchProfile {
  return buildAssistantProfile({
    home: "/home/owner",
    stateDir: "/home/owner/.wa-agent",
    workspaceDir: cwd,
    parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner", ...parentEnv },
    extraEnv: fake.env,
    model: "sonnet",
    allowedTools: ["mcp__wa__wa_chats_list"],
  });
}

function request(
  over: Partial<ClaudeRunRequest> & { previousCostUsdTotal?: number; approvalPending?: () => boolean } = {},
) {
  return {
    runId: "run-1",
    prompt: "hello there",
    sessionId: SESSION,
    resume: false,
    cwd,
    profile: profile(),
    mcpConfig: { wa: WA_SERVER },
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

function runner(over: Partial<ConstructorParameters<typeof SpawnClaudeRunner>[0]> = {}) {
  return new SpawnClaudeRunner({ ...fake.runnerOptions(), runtimeDir, killGraceMs: 300, ...over });
}

function run(scenario: FakeScenario, req = request(), opts = {}) {
  fake.setScenario(scenario);
  return runner(opts).run(req);
}

describe("SpawnClaudeRunner success path", () => {
  it("given a successful stream, when running, then the result is parsed and the prompt came by stdin, not argv", async () => {
    const events: ClaudeEvent[] = [];
    const result = await run(scenarios.success("pong", 0.01), request({ onEvent: (e) => events.push(e) }));
    expect(result).toMatchObject({
      ok: true,
      text: "pong",
      sessionId: SESSION,
      numTurns: 1,
      costUsdTotal: 0.01,
    });
    expect(result.failure).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(["init", "text", "rate_limit", "result"]);
    const rec = fake.record();
    expect(rec.stdin).toBe("hello there");
    expect(rec.argv.join(" ")).not.toContain("hello there");
    expect(rec.cwd).toContain("runner-cwd-");
  });

  it("given images in the request, when running, then the turn goes as ONE stream-json user message with the text first and the images in order", async () => {
    const images = [
      { mediaType: "image/jpeg" as const, data: "AAAA" },
      { mediaType: "image/png" as const, data: "BBBB" },
    ];
    const result = await run(scenarios.success("vi a foto"), request({ images }));
    expect(result).toMatchObject({ ok: true, text: "vi a foto" });
    const rec = fake.record();
    expect(rec.argv[rec.argv.indexOf("--input-format") + 1]).toBe("stream-json");
    const line = JSON.parse(rec.stdin.trim());
    expect(line).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "hello there" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } },
        ],
      },
    });
  });

  it("given no images, when running, then the prompt goes as plain text and there is no --input-format", async () => {
    await run(scenarios.success(), request({ images: [] }));
    const rec = fake.record();
    expect(rec.argv).not.toContain("--input-format");
    expect(rec.stdin).toBe("hello there");
  });

  it("given no cost cap (subscription use), when running, then --max-budget-usd is left out and --max-turns stays", async () => {
    await run(scenarios.success(), request({ limits: { ...LIMITS, maxBudgetUsd: null } }));
    const { argv } = fake.record();
    expect(argv).not.toContain("--max-budget-usd");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("7");
  });

  it("given no text callback, when running, then the invocation keeps the flags it always had (no partial messages)", async () => {
    await run(scenarios.success());
    expect(fake.record().argv).not.toContain("--include-partial-messages");
  });

  it("given a text callback, when running, then partial messages are on and the deltas arrive through it", async () => {
    const deltas: TextDelta[] = [];
    const lines = readFileSync(join(import.meta.dirname, "fixtures", "partial-text.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    const result = await run(
      { steps: lines.map((line) => ({ emit: JSON.parse(line) as Record<string, unknown> })) },
      request({ onTextDelta: (d) => deltas.push(d) }),
    );
    expect(fake.record().argv).toContain("--include-partial-messages");
    expect(result).toMatchObject({ ok: true, text: "Here is the **summary**:\n- one\n- two" });
    expect(deltas.map((d) => d.text).join("")).toBe(result.text);
  });

  it("given a text callback and a backend that sends no partial text, when running, then the answer is whole and nothing fails", async () => {
    const deltas: TextDelta[] = [];
    const events: ClaudeEvent[] = [];
    const result = await run(
      scenarios.success("whole block"),
      request({ onTextDelta: (d) => deltas.push(d), onEvent: (e) => events.push(e) }),
    );
    expect(result).toMatchObject({ ok: true, text: "whole block" });
    expect(deltas).toEqual([]);
    expect(events).toContainEqual({ type: "text", text: "whole block" });
  });

  it("given a new session, when running, then --session-id is used with the limits and the isolation flags", async () => {
    await run(scenarios.success());
    const { argv } = fake.record();
    expect(argv.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(argv[argv.indexOf("--session-id") + 1]).toBe(SESSION);
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("7");
    expect(argv[argv.indexOf("--max-budget-usd") + 1]).toBe("0.25");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--disable-slash-commands");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1] as string);
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.permissions.deny).toContain("Bash(wa *)");
  });

  it("given a resumed session with fork, when running, then --resume and --fork-session are used", async () => {
    await run(scenarios.success(), request({ resume: true, forkSession: true }));
    const { argv } = fake.record();
    expect(argv[argv.indexOf("--resume") + 1]).toBe(SESSION);
    expect(argv).toContain("--fork-session");
    expect(argv).not.toContain("--session-id");
  });

  it("given --resume totals, when the previous total is 0.40 and the new one 0.55, then costUsdDelta is the difference", async () => {
    const result = await run(
      scenarios.success("ok", 0.55),
      request({ resume: true, previousCostUsdTotal: 0.4 }),
    );
    expect(result.costUsdTotal).toBeCloseTo(0.55);
    expect(result.costUsdDelta).toBeCloseTo(0.15);
  });

  it("given the previous total from the runner hook, when running, then the delta uses it and never goes negative", async () => {
    const asked: string[] = [];
    const hook = (id: string) => {
      asked.push(id);
      return 0.2;
    };
    const first = await run(scenarios.success("ok", 0.25), request({ resume: true }), {
      previousCostTotal: hook,
    });
    expect(first.costUsdDelta).toBeCloseTo(0.05);
    expect(asked).toEqual([SESSION]);
    const reset = await run(scenarios.success("ok", 0.1), request({ resume: true }), {
      previousCostTotal: hook,
    });
    expect(reset.costUsdDelta).toBe(0);
  });

  it("given permission denials in the result, when running, then they are mapped", async () => {
    const result = await run({
      steps: [
        ev.init(),
        ev.result({ permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: {} }] }),
      ],
    });
    expect(result.permissionDenials).toEqual([{ toolName: "Bash", toolUseId: "toolu_1" }]);
  });
});

describe("SpawnClaudeRunner mcp config and environment", () => {
  it("given an assistant run, when running, then mcp-config is a private temp file with wa and wa-perm, removed afterwards", async () => {
    const perm = { command: "/bin/wa-mcp", args: ["--profile", "perm"], env: {} };
    await run(scenarios.success(), request(), { permissionServer: perm });
    const rec = fake.record();
    const seenPath = rec.argv[rec.argv.indexOf("--mcp-config") + 1] as string;
    expect(seenPath.startsWith(runtimeDir)).toBe(true);
    expect(Object.keys((rec.mcpConfig as { mcpServers: object }).mcpServers)).toEqual(["wa", "wa-perm"]);
    expect(rec.argv.join(" ")).not.toContain("run-secret-token");
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  it("given the account switcher, when running an assistant turn, then cca is in the mcp-config and its failure does not end the run", async () => {
    const perm = { command: "/bin/wa-mcp", args: ["--profile", "perm"], env: {} };
    const cca = { command: "/bin/cca", args: ["mcp"], env: {} };
    const result = await run(
      {
        steps: [
          ev.init({
            mcp_servers: [
              { name: "wa", status: "connected" },
              { name: "wa-perm", status: "connected" },
              { name: "cca", status: "failed" },
            ],
          }),
          ev.text("pronto"),
          ev.result({ result: "pronto" }),
        ],
      },
      { ...request(), mcpConfig: { wa: WA_SERVER, cca } },
      { permissionServer: perm },
    );
    expect(Object.keys((fake.record().mcpConfig as { mcpServers: object }).mcpServers)).toEqual([
      "wa",
      "cca",
      "wa-perm",
    ]);
    expect(result).toMatchObject({ ok: true });
  });

  it("given the mcp-config file, when the child reads it, then it is mode 0600 inside a 0700 directory", async () => {
    // The fake reads the file during the run; here the permissions are checked by creating it through the runner with hang and abort.
    const ac = new AbortController();
    fake.setScenario(scenarios.hang());
    const pending = runner().run(request({ signal: ac.signal }));
    await waitFor(() => readdirSync(runtimeDir).length === 1);
    const dir = join(runtimeDir, readdirSync(runtimeDir)[0] as string);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "mcp.json")).mode & 0o777).toBe(0o600);
    ac.abort();
    await pending;
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  it("given a delegated run, when running, then the wa server is not in the mcp-config", async () => {
    const delegated = buildDelegatedProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      parentEnv: { PATH: process.env.PATH ?? "" },
      extraEnv: fake.env,
      model: "sonnet",
      sessionCwd: cwd,
      mode: "readonly",
    });
    await run(scenarios.success(), request({ profile: delegated }));
    const rec = fake.record();
    expect(rec.mcpConfig).toEqual({ mcpServers: {} });
    expect(rec.argv).toContain("dontAsk");
  });

  it("given a readonly delegated run with a notify server and extra tools, when running, then wa-notify is in the 0600 config and the tool is allowed", async () => {
    const delegated = buildDelegatedProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      parentEnv: { PATH: process.env.PATH ?? "" },
      extraEnv: fake.env,
      model: "sonnet",
      sessionCwd: cwd,
      mode: "readonly",
    });
    const notify = {
      command: "/bin/wa-mcp",
      args: ["--notify"],
      env: { WA_NOTIFY_TOKEN: "notify-secret-token" },
    };
    await run(
      scenarios.success(),
      request({
        profile: delegated,
        notifyServer: notify,
        extraAllowedTools: ["mcp__wa-notify__wa_agent_notify"],
      }),
    );
    const rec = fake.record();
    expect(Object.keys((rec.mcpConfig as { mcpServers: object }).mcpServers)).toEqual(["wa-notify"]);
    const allowed = rec.argv[rec.argv.indexOf("--allowedTools") + 1] as string;
    expect(allowed.split(",")).toContain("mcp__wa-notify__wa_agent_notify");
    expect(allowed).toContain("Read(");
    expect(rec.argv.join(" ")).not.toContain("notify-secret-token");
  });

  describe("session browser in the mcp-config", () => {
    const BROWSER = {
      command: "/opt/homebrew/bin/npx",
      args: ["-y", "@playwright/mcp@0.0.85", "--headless", "--isolated"],
      env: { HOME: "/home/owner", PATH: "/usr/bin" },
    };
    const delegated = (mode: "readonly" | "approve-each" | "auto", browser: boolean, launchMode?: "bypass") =>
      buildDelegatedProfile({
        home: "/home/owner",
        stateDir: "/home/owner/.wa-agent",
        parentEnv: { PATH: process.env.PATH ?? "" },
        extraEnv: fake.env,
        model: "sonnet",
        sessionCwd: cwd,
        mode,
        browser,
        ...(launchMode ? { launchMode } : {}),
      });
    const serversOf = () => Object.keys((fake.record().mcpConfig as { mcpServers: object }).mcpServers);

    it("given an auto delegated run with the browser, when running, then playwright is in the 0600 config with its argv and the tools are allowed", async () => {
      await run(
        scenarios.success(),
        request({ profile: delegated("auto", true), browserServer: BROWSER, permissionServer: WA_SERVER }),
      );
      const rec = fake.record();
      const servers = (rec.mcpConfig as { mcpServers: Record<string, unknown> }).mcpServers;
      expect(servers.playwright).toEqual(BROWSER);
      expect(servers.wa).toBeUndefined();
      expect(rec.argv[rec.argv.indexOf("--allowedTools") + 1]).toContain("mcp__playwright__browser_navigate");
    });

    it("given an auto run under bypass with the browser, when running, then playwright is mounted and the bypass flag is present", async () => {
      await run(
        scenarios.success(),
        request({ profile: delegated("auto", true, "bypass"), browserServer: BROWSER }),
      );
      expect(serversOf()).toContain("playwright");
      expect(fake.record().argv).toContain("--dangerously-skip-permissions");
    });

    it("given readonly or approve-each profiles, when a browser server is handed in anyway, then it is not mounted", async () => {
      for (const mode of ["readonly", "approve-each"] as const) {
        await run(scenarios.success(), request({ profile: delegated(mode, true), browserServer: BROWSER }));
        expect(serversOf()).not.toContain("playwright");
      }
    });

    it("given an auto profile built without the browser flag, when a server is handed in anyway, then it is not mounted", async () => {
      await run(scenarios.success(), request({ profile: delegated("auto", false), browserServer: BROWSER }));
      expect(serversOf()).not.toContain("playwright");
    });

    it("given the assistant's main run, when a browser server is handed in anyway, then it is never mounted", async () => {
      await run(scenarios.success(), request({ browserServer: BROWSER }));
      expect(serversOf()).toEqual(["wa"]);
    });
  });

  it("given an onSpawn callback, when the child starts, then it receives the pid (and a throwing callback does not break the run)", async () => {
    const pids: number[] = [];
    const ok = await run(scenarios.success(), request({ onSpawn: (pid) => pids.push(pid) }));
    expect(ok.ok).toBe(true);
    expect(pids).toHaveLength(1);
    expect(pids[0]).toBeGreaterThan(0);
    const survived = await run(
      scenarios.success(),
      request({
        onSpawn: () => {
          throw new Error("consumer bug");
        },
      }),
    );
    expect(survived.ok).toBe(true);
  });

  it("given zero limits (session runs), when the child stays quiet, then neither clock kills it", async () => {
    const clock = new FakeClock();
    const ac = new AbortController();
    fake.setScenario(scenarios.hang());
    const pending = runner({ clock }).run(
      request({ signal: ac.signal, limits: { ...LIMITS, wallClockMs: 0, idleMs: 0 } }),
    );
    await waitFor(() => readdirSync(runtimeDir).length === 1);
    clock.advance(24 * 3_600_000);
    expect(readdirSync(runtimeDir)).toHaveLength(1);
    ac.abort();
    expect((await pending).failure).toBe("killed");
  });

  it("given a bypass delegated profile, when running, then the flag reaches the child; an assistant profile with the flag is refused before spawn", async () => {
    const bypass = buildDelegatedProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      parentEnv: { PATH: process.env.PATH ?? "" },
      extraEnv: fake.env,
      model: "sonnet",
      sessionCwd: cwd,
      mode: "approve-each",
      launchMode: "bypass",
    });
    await run(scenarios.success(), request({ profile: bypass }));
    expect(fake.record().argv).toContain("--dangerously-skip-permissions");
    const forged: LaunchProfile = {
      ...profile(),
      argv: [...profile().argv, "--dangerously-skip-permissions"],
    };
    const refused = await run(scenarios.success(), request({ profile: forged }));
    expect(refused.failure).toBe("spawn_error");
  });

  it("given a parent env with an API key and cloud credentials, when running, then the child never sees them", async () => {
    const dirty = profile({
      ANTHROPIC_API_KEY: "sk-not-real",
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      AWS_SECRET_ACCESS_KEY: "a",
      GH_TOKEN: "g",
      UNRELATED_SECRET: "u",
    });
    // Even if a caller injects the key into an already built profile, the runner removes it again.
    const tampered: LaunchProfile = { ...dirty, env: { ...dirty.env, ANTHROPIC_API_KEY: "sk-injected" } };
    await run(scenarios.success(), request({ profile: tampered }));
    const keys = fake.record().envKeys;
    for (const bad of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "GH_TOKEN",
      "UNRELATED_SECRET",
    ]) {
      expect(keys).not.toContain(bad);
    }
    expect(keys).toEqual(expect.arrayContaining(["PATH", "HOME", "FAKE_CLAUDE_SCENARIO"]));
  });
});

describe("SpawnClaudeRunner failures", () => {
  it("given api_retry authentication_failed, when running, then failure not_logged_in", async () => {
    const result = await run(scenarios.authFailure());
    expect(result).toMatchObject({ ok: false, failure: "not_logged_in" });
  });

  it("given a rejected rate limit, when running, then usage_limit with the reset time", async () => {
    const result = await run(scenarios.usageLimit(1_800_000_999));
    expect(result).toMatchObject({ ok: false, failure: "usage_limit", usageLimitResetsAt: 1_800_000_999 });
  });

  it("given no event for idleMs, when running, then SIGINT and failure idle_timeout", async () => {
    const started = Date.now();
    const result = await run(scenarios.hang(), request({ limits: { ...LIMITS, idleMs: 300 } }));
    expect(result).toMatchObject({ ok: false, failure: "idle_timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("given a child that ignores SIGINT, when the grace expires, then SIGKILL ends it with the same failure", async () => {
    const result = await run(scenarios.hangIgnoringSigint(), request({ limits: { ...LIMITS, idleMs: 200 } }));
    expect(result).toMatchObject({ ok: false, failure: "idle_timeout" });
  });

  it("given a wall clock smaller than the run, when running, then failure timeout", async () => {
    const steady: FakeScenario = {
      steps: [ev.init(), { sleep: 100 }, ev.text("a"), { sleep: 100 }, ev.text("b"), { hang: true }],
    };
    const result = await run(steady, request({ limits: { ...LIMITS, wallClockMs: 400, idleMs: 5000 } }));
    expect(result).toMatchObject({ ok: false, failure: "timeout" });
  });

  it("given an abort signal during the run, when aborting, then failure killed", async () => {
    const ac = new AbortController();
    fake.setScenario(scenarios.hang());
    const pending = runner().run(request({ signal: ac.signal }));
    await waitFor(() => readdirSync(runtimeDir).length === 1);
    ac.abort();
    expect(await pending).toMatchObject({ ok: false, failure: "killed" });
  });

  it("given a child that started a grandchild, when the run is aborted, then the whole process group dies (no orphan)", async () => {
    const pidFile = join(cwd, "grandchild.pid");
    const ac = new AbortController();
    fake.setScenario({ ignoreSigint: true, steps: [ev.init(), { spawnChild: pidFile }, { hang: true }] });
    const pending = runner().run(request({ signal: ac.signal }));
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(isAlive(grandchild)).toBe(true);

    ac.abort();
    const result = await pending;

    expect(result).toMatchObject({ ok: false, failure: "killed" });
    await waitFor(() => !isAlive(grandchild));
  });

  it("given a child that exits on its own leaving a grandchild, when it ends, then the leftover process is swept", async () => {
    const pidFile = join(cwd, "leftover.pid");
    const result = await run({ steps: [ev.init(), { spawnChild: pidFile }, ...scenarios.success().steps] });

    expect(result.ok).toBe(true);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !isAlive(grandchild));
  });

  it("given a state dir that does not exist yet, when running, then the runtime dir is created with 0700", async () => {
    const nested = join(runtimeDir, "state", "runtime");

    await run(scenarios.success(), request(), { runtimeDir: nested });

    expect(statSync(nested).mode & 0o777).toBe(0o700);
  });

  it("given an already aborted signal, when running, then killed without spawning", async () => {
    const ac = new AbortController();
    ac.abort();
    fake.setScenario(scenarios.success());
    expect(await runner().run(request({ signal: ac.signal }))).toMatchObject({ failure: "killed" });
  });

  it("given a missing binary, when running, then failure binary_missing", async () => {
    const result = await new SpawnClaudeRunner({ command: join(cwd, "no-such-claude"), runtimeDir }).run(
      request(),
    );
    expect(result).toMatchObject({ ok: false, failure: "binary_missing" });
  });

  it("given a missing cwd, when running, then spawn_error (not binary_missing)", async () => {
    fake.setScenario(scenarios.success());
    expect(await runner().run(request({ cwd: join(cwd, "gone") }))).toMatchObject({ failure: "spawn_error" });
  });

  it("given a malformed line in the stream, when running, then the run still succeeds", async () => {
    const result = await run(scenarios.malformedLine());
    expect(result).toMatchObject({ ok: true, text: "still fine" });
  });

  it("given exit zero without a result event, when running, then parse_error", async () => {
    expect(await run(scenarios.noResult())).toMatchObject({ ok: false, failure: "parse_error" });
  });

  it("given a nonzero exit without a result, when running, then exit_nonzero and a diagnostic with the stderr tail", async () => {
    const diagnostics: { exitCode: number | null; stderrTail: string }[] = [];
    const result = await run(scenarios.exitNonzero(3), request(), {
      onDiagnostic: (d: never) => diagnostics.push(d),
    });
    expect(result).toMatchObject({ ok: false, failure: "exit_nonzero" });
    expect(diagnostics[0]).toMatchObject({ exitCode: 3, stderrTail: "boom\n" });
  });

  it("given a profile without the isolation flags, when running, then the runner refuses to spawn", async () => {
    const bad: LaunchProfile = { ...profile(), argv: ["--dangerously-skip-permissions"] };
    expect(await run(scenarios.success(), request({ profile: bad }))).toMatchObject({
      ok: false,
      failure: "spawn_error",
    });
    expect(() => fake.record()).toThrow();
  });

  it("given a throwing onEvent consumer, when running, then the run is unaffected", async () => {
    const result = await run(
      scenarios.success(),
      request({
        onEvent: () => {
          throw new Error("consumer bug");
        },
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("SpawnClaudeRunner approvals and the idle clock", () => {
  it("given a pending permission-tool call longer than idleMs, when running, then idle is not counted and the run succeeds", async () => {
    const result = await run(
      scenarios.permissionPrompt(700),
      request({ limits: { ...LIMITS, idleMs: 250 } }),
    );
    expect(result).toMatchObject({ ok: true, text: "done" });
  });

  it("given the same silence from an ordinary tool call, when running, then idle_timeout still fires", async () => {
    const silent: FakeScenario = {
      steps: [ev.init(), ev.toolUse("toolu_X", "mcp__wa__wa_chats_list"), { hang: true }],
    };
    const result = await run(silent, request({ limits: { ...LIMITS, idleMs: 250 } }));
    expect(result).toMatchObject({ ok: false, failure: "idle_timeout" });
  });

  it("given a silent run and approvalPending true, when idleMs elapses, then the run is not idle-killed until it is aborted", async () => {
    const ac = new AbortController();
    const silent: FakeScenario = {
      steps: [ev.init(), ev.toolUse("toolu_X", "mcp__wa__wa_chats_list"), { hang: true }],
    };
    fake.setScenario(silent);
    const pending = runner().run(
      request({ signal: ac.signal, limits: { ...LIMITS, idleMs: 150 }, approvalPending: () => true }),
    );
    await new Promise((r) => setTimeout(r, 700));
    ac.abort();
    expect(await pending).toMatchObject({ ok: false, failure: "killed" });
  });

  it("given the approval ends while the run stays silent, when idleMs elapses again, then idle_timeout fires", async () => {
    let waiting = true;
    setTimeout(() => {
      waiting = false;
    }, 300);
    const silent: FakeScenario = {
      steps: [ev.init(), ev.toolUse("toolu_X", "mcp__wa__wa_chats_list"), { hang: true }],
    };
    const result = await run(
      silent,
      request({ limits: { ...LIMITS, idleMs: 150 }, approvalPending: () => waiting }),
    );
    expect(result).toMatchObject({ ok: false, failure: "idle_timeout" });
  });

  it("given idleMs 0 and wallClockMs 0 (session runs), when the run is quiet, then nothing kills it", async () => {
    const ac = new AbortController();
    fake.setScenario(scenarios.hang());
    const pending = runner().run(
      request({ signal: ac.signal, limits: { ...LIMITS, idleMs: 0, wallClockMs: 0 } }),
    );
    await new Promise((r) => setTimeout(r, 600));
    ac.abort();
    expect(await pending).toMatchObject({ ok: false, failure: "killed" });
  });

  it("given an approval pending for 40 minutes of fake time, when idleMs is 120 s, then the run is not idle-killed", async () => {
    const clock = new FakeClock();
    const ac = new AbortController();
    fake.setScenario(scenarios.hang());
    const pending = runner({ clock }).run(
      request({
        signal: ac.signal,
        limits: { ...LIMITS, wallClockMs: 0, idleMs: 120_000 },
        approvalPending: () => true,
      }),
    );
    await new Promise((r) => setTimeout(r, 300));
    clock.advance(40 * 60_000);
    ac.abort();
    clock.advance(1000);
    expect(await pending).toMatchObject({ ok: false, failure: "killed" });
  });

  it("given tool events, when running, then onEvent receives tool_use and tool_result in order", async () => {
    const events: ClaudeEvent[] = [];
    await run(scenarios.permissionPrompt(0), request({ onEvent: (e) => events.push(e) }));
    expect(events.map((e) => e.type)).toEqual(["init", "tool_use", "tool_result", "text", "result"]);
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("SpawnClaudeRunner startup and MCP servers", () => {
  const PERM = { command: "/bin/wa-mcp", args: ["--perm"], env: {} };
  const markup =
    '<invoke name="wa_sessions_inbox_send">\n<parameter name="ownerWords">true</parameter>\n</invoke>';

  it("Given the wa server still pending at init (24/11 07:01), when running, then the run ends as tools_unavailable and the markup never comes back", async () => {
    const result = await run(
      {
        steps: [
          ev.init({
            mcp_servers: [
              { name: "wa", status: "pending" },
              { name: "wa-perm", status: "connected" },
            ],
          }),
          { sleep: 300 },
          ev.text(markup),
          ev.result({ result: markup }),
        ],
      },
      request(),
      { permissionServer: PERM },
    );
    expect(result).toMatchObject({ ok: false, failure: "tools_unavailable", text: "" });
  });

  it("Given the permission server failed at init, when running an assistant turn, then it is tools_unavailable too", async () => {
    const result = await run(
      {
        steps: [
          ev.init({
            mcp_servers: [
              { name: "wa", status: "connected" },
              { name: "wa-perm", status: "failed" },
            ],
          }),
          { hang: true },
        ],
      },
      request(),
      { permissionServer: PERM },
    );
    expect(result).toMatchObject({ ok: false, failure: "tools_unavailable" });
  });

  it("Given every server connected, when running, then the run goes on normally", async () => {
    const result = await run(
      {
        steps: [
          ev.init({
            mcp_servers: [
              { name: "wa", status: "connected" },
              { name: "wa-perm", status: "connected" },
            ],
          }),
          ev.text("pong"),
          ev.result(),
        ],
      },
      request(),
      { permissionServer: PERM },
    );
    expect(result).toMatchObject({ ok: true, text: "pong" });
  });

  it("Given a tool-less run (no wa server) with the permission server pending, when running, then nothing is required and it succeeds", async () => {
    const result = await run(
      {
        steps: [
          ev.init({ mcp_servers: [{ name: "wa-perm", status: "pending" }] }),
          ev.text("x"),
          ev.result(),
        ],
      },
      request({ mcpConfig: undefined }),
      { permissionServer: PERM },
    );
    expect(result).toMatchObject({ ok: true });
  });

  it("Given silence before init longer than idleMs but within the startup grace, when the init arrives, then the run is not killed", async () => {
    const result = await run(
      {
        steps: [{ sleep: 500 }, ev.init(), ev.text("late but fine"), ev.result({ result: "late but fine" })],
      },
      request({ limits: { ...LIMITS, idleMs: 200 } }),
      { startupGraceMs: 3000 },
    );
    expect(result).toMatchObject({ ok: true, text: "late but fine" });
  });

  it("Given no init within the startup grace, when running, then the failure is startup_timeout, not idle_timeout", async () => {
    const result = await run({ steps: [{ hang: true }] }, request({ limits: { ...LIMITS, idleMs: 100 } }), {
      startupGraceMs: 300,
    });
    expect(result).toMatchObject({ ok: false, failure: "startup_timeout" });
  });

  it("Given an assistant profile, when built, then the child gets MCP_TIMEOUT of 90 s", async () => {
    await run(scenarios.success());
    expect(fake.record().envKeys).toContain("MCP_TIMEOUT");
    expect(profile().env.MCP_TIMEOUT).toBe("90000");
  });
});

describe("unavailableMcpServers", () => {
  it("Given an empty or absent list, when checked, then nothing is decided", () => {
    expect(unavailableMcpServers([], ["wa"])).toEqual([]);
  });
  it("Given a required server missing from a non-empty list, when checked, then it is unavailable", () => {
    expect(unavailableMcpServers([{ name: "wa-perm", status: "connected" }], ["wa", "wa-perm"])).toEqual([
      "wa",
    ]);
  });
});
