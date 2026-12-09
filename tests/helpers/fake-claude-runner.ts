/**
 * Runner fakes for the assistant tests.
 *
 * 1. `FakeClaudeRunner`: implements the `ClaudeRunner` port in memory, with scripted responses, for the
 *    modules that consume the runner (queue, session delegation) without any process.
 * 2. `FakeClaudeProcess`: prepares `fake-claude.mjs` (a fake `claude -p`, a real process) to test
 *    `SpawnClaudeRunner` end to end: spawn, stdin, stream-json, signals and exit codes.
 * 3. Builders for stream-json events in the format observed in `claude` 2.1.325.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeRunnerOptions } from "../../src/agent/runner/claude-runner.js";
import type { ClaudeRunner, ClaudeRunRequest, ClaudeRunResult } from "../../src/core/agent-ports.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FAKE_CLAUDE_PATH = join(HERE, "fake-claude.mjs");

// ---- eventos stream-json ------------------------------------------------------------------

export type FakeStep =
  | { emit: Record<string, unknown> }
  | { raw: string }
  | { sleep: number }
  | { stderr: string }
  | { hang: true }
  | { spawnChild: string }
  | { exit: number }
  /** Calls the gateway from the environment as `claude` would and records status and body in `log`. */
  | { gatewayCall: { log: string } };

export interface FakeScenario {
  ignoreSigint?: boolean;
  steps: FakeStep[];
  /** Steps of each account, by folder (`CLAUDE_CONFIG_DIR`); the others use `steps`. */
  byConfigDir?: Record<string, FakeStep[]>;
}

/** A spawned process, as the fake recorded it. */
export interface FakeSpawn {
  configDir: string | null;
  sessionId: string;
  resume: boolean;
  stdin: string;
}

export const ev = {
  init: (extra: Record<string, unknown> = {}): FakeStep => ({
    emit: {
      type: "system",
      subtype: "init",
      session_id: "$SESSION_ID",
      tools: [],
      mcp_servers: [],
      model: "claude-sonnet-5-5",
      permissionMode: "default",
      apiKeySource: "none",
      ...extra,
    },
  }),
  text: (text: string): FakeStep => ({
    emit: {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
      session_id: "$SESSION_ID",
    },
  }),
  toolUse: (id: string, name: string, input: unknown = {}): FakeStep => ({
    emit: {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
      session_id: "$SESSION_ID",
    },
  }),
  toolResult: (id: string, isError = false): FakeStep => ({
    emit: {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content: [{ type: "text", text: "ok" }],
            ...(isError ? { is_error: true } : {}),
          },
        ],
      },
      session_id: "$SESSION_ID",
    },
  }),
  rateLimit: (status: string, resetsAt = 1_800_000_000): FakeStep => ({
    emit: {
      type: "rate_limit_event",
      rate_limit_info: { status, resetsAt, rateLimitType: "five_hour" },
      session_id: "$SESSION_ID",
    },
  }),
  apiRetry: (error: string, extra: Record<string, unknown> = {}): FakeStep => ({
    emit: { type: "system", subtype: "api_retry", error, session_id: "$SESSION_ID", ...extra },
  }),
  hookStarted: (): FakeStep => ({
    emit: { type: "system", subtype: "hook_started", hook_name: "SessionStart", session_id: "$SESSION_ID" },
  }),
  result: (over: Record<string, unknown> = {}): FakeStep => ({
    emit: {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      result: "pong",
      total_cost_usd: 0.01,
      permission_denials: [],
      terminal_reason: "completed",
      api_error_status: null,
      session_id: "$SESSION_ID",
      ...over,
    },
  }),
};

/** Roteiros prontos. */
export const scenarios = {
  success: (text = "pong", totalCostUsd = 0.01): FakeScenario => ({
    steps: [
      ev.init(),
      ev.text(text),
      ev.rateLimit("allowed"),
      ev.result({ result: text, total_cost_usd: totalCostUsd }),
    ],
  }),
  authFailure: (): FakeScenario => ({
    steps: [
      ev.init(),
      ev.apiRetry("authentication_failed", { error_status: 401 }),
      ev.result({
        is_error: true,
        subtype: "success",
        result: "Invalid API key",
        api_error_status: 401,
        num_turns: 0,
      }),
      { exit: 1 },
    ],
  }),
  usageLimit: (resetsAt = 1_800_000_000): FakeScenario => ({
    steps: [
      ev.init(),
      ev.rateLimit("rejected", resetsAt),
      ev.result({ is_error: true, result: "5-hour limit reached", api_error_status: 429, num_turns: 0 }),
      { exit: 1 },
    ],
  }),
  permissionPrompt: (decisionDelayMs = 0): FakeScenario => ({
    steps: [
      ev.init(),
      ev.toolUse("toolu_PERM", "mcp__wa-perm__wa_agent_permission", { tool_name: "x" }),
      { sleep: decisionDelayMs },
      ev.toolResult("toolu_PERM"),
      ev.text("done"),
      ev.result({ result: "done" }),
    ],
  }),
  hang: (): FakeScenario => ({ steps: [ev.init(), { hang: true }] }),
  hangIgnoringSigint: (): FakeScenario => ({ ignoreSigint: true, steps: [ev.init(), { hang: true }] }),
  malformedLine: (): FakeScenario => ({
    steps: [
      ev.init(),
      { raw: "this is not json {" },
      ev.text("still fine"),
      ev.result({ result: "still fine" }),
    ],
  }),
  noResult: (): FakeScenario => ({ steps: [ev.init(), ev.text("partial")] }),
  exitNonzero: (code = 3): FakeScenario => ({ steps: [{ stderr: "boom\n" }, { exit: code }] }),
};

// ---- processo falso -----------------------------------------------------------------------

export class FakeClaudeProcess {
  readonly dir: string;
  readonly scenarioPath: string;
  readonly recordPath: string;
  readonly spawnLogPath: string;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
    this.scenarioPath = join(this.dir, "scenario.json");
    this.recordPath = join(this.dir, "record.json");
    this.spawnLogPath = join(this.dir, "spawns.jsonl");
  }

  setScenario(scenario: FakeScenario): void {
    writeFileSync(this.scenarioPath, JSON.stringify(scenario));
  }

  /** Variables the profile must pass on (`extraEnv`), since the runner filters the rest of the environment. */
  get env(): Record<string, string> {
    return {
      FAKE_CLAUDE_SCENARIO: this.scenarioPath,
      FAKE_CLAUDE_RECORD: this.recordPath,
      FAKE_CLAUDE_SPAWN_LOG: this.spawnLogPath,
    };
  }

  runnerOptions(): Pick<ClaudeRunnerOptions, "command" | "commandPrefixArgs"> {
    return { command: process.execPath, commandPrefixArgs: [FAKE_CLAUDE_PATH] };
  }

  /** What the child received: argv, stdin, environment variable names, cwd and the `--mcp-config` it read. */
  record(): {
    argv: string[];
    stdin: string;
    envKeys: string[];
    cwd: string;
    mcpConfig: unknown;
    configDir: string | null;
  } {
    return JSON.parse(readFileSync(this.recordPath, "utf8"));
  }

  /** Each spawned process, in order (account, session, whether it resumed and the prompt received). */
  spawns(): FakeSpawn[] {
    if (!existsSync(this.spawnLogPath)) return [];
    return readFileSync(this.spawnLogPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as FakeSpawn);
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

// ---- in-memory runner --------------------------------------------------------------------

export type FakeRunScript = Partial<ClaudeRunResult> & {
  events?: Parameters<NonNullable<ClaudeRunRequest["onEvent"]>>[0][];
};

/** Scripted `ClaudeRunner`: returns the results in order and records every request. */
export class FakeClaudeRunner implements ClaudeRunner {
  readonly requests: ClaudeRunRequest[] = [];
  private readonly queue: FakeRunScript[];

  constructor(script: FakeRunScript[] = []) {
    this.queue = [...script];
  }

  enqueue(script: FakeRunScript): void {
    this.queue.push(script);
  }

  async run(req: ClaudeRunRequest): Promise<ClaudeRunResult> {
    this.requests.push(req);
    const next = this.queue.shift() ?? {};
    for (const e of next.events ?? []) req.onEvent?.(e);
    const { events: _events, ...rest } = next;
    return {
      ok: true,
      text: "ok",
      sessionId: req.sessionId,
      numTurns: 1,
      costUsdDelta: 0,
      costUsdTotal: 0,
      permissionDenials: [],
      ...rest,
    };
  }
}
