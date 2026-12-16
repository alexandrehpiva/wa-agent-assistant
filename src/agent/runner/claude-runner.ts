/**
 * Runner for `claude -p`: one process per turn, prompt through stdin (outside argv/`ps`), stream-json read by
 * `StreamParser`, wall-clock and idle limits, SIGINT then SIGKILL, and failure mapping. It does not decide
 * taint: it only forwards events through `onEvent`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudeEvent,
  type ClaudeRunner,
  type ClaudeRunRequest,
  type ClaudeRunResult,
  type Clock,
  systemClock,
} from "../../core/agent-ports.js";
import type { ModelProvider, ProviderLaunch, ProviderPrepareResult } from "../../core/model-provider.js";
import { AnthropicProvider } from "../providers/anthropic-provider.js";
import {
  buildGroupBrowserConfig,
  buildMcpConfig,
  CCA_MCP_SERVER_NAME,
  GROUP_BROWSER_SERVER_NAME,
  MCP_CONNECT_TIMEOUT_MS,
  type McpServerSpec,
  PERMISSION_TOOL,
  profileGrantsBrowser,
  validateArgv,
  withExtraAllowedTools,
  withProviderEnv,
  withProviderModel,
} from "./launch-profile.js";
import { type ParsedResult, StreamParser, type StreamState } from "./stream-parser.js";

type Failure = NonNullable<ClaudeRunResult["failure"]>;

/** Margin over the MCP connection deadline for `claude` to open the conversation (startup under load). */
const STARTUP_MARGIN_MS = 60_000;

/**
 * Required MCP servers that `system/init` showed as not connected. An empty or missing list in `init` decides
 * nothing (old or unknown format): the final-text guard of the pipeline covers that case. A required server
 * missing from a non-empty list counts as not connected.
 */
export function unavailableMcpServers(
  servers: readonly { name: string; status: string }[],
  required: readonly string[],
): string[] {
  if (servers.length === 0 || required.length === 0) return [];
  return required.filter((name) => servers.find((s) => s.name === name)?.status !== "connected");
}

/**
 * The port request, plus the previous accumulated total of the session to compute the cost of the run.
 *
 * `limits.idleMs <= 0` disables the idle clock and `limits.wallClockMs <= 0` disables the wall clock (session
 * runs started by the assistant have no time limit; the "no signal" warning is only a notification, from
 * another module). `approvalPending` tells whether an approval request is waiting for the owner in this run:
 * while there is one, the idle clock does not kill, regardless of whether the runner saw the `tool_use` in
 * the stream.
 */
export type RunnerRequest = ClaudeRunRequest & {
  previousCostUsdTotal?: number;
  approvalPending?: () => boolean;
};

export interface ClaudeRunnerOptions {
  /** Absolute path of `claude` (launchd has a minimal PATH). */
  command: string;
  /** Arguments before Claude's own (used by tests: `node fake-claude.mjs`). */
  commandPrefixArgs?: readonly string[];
  /** MCP server of the permission tool (`wa-perm`); without it there is no `--mcp-config` with that server. */
  permissionServer?: McpServerSpec;
  clock?: Clock;
  /** Wait between SIGINT and SIGKILL. */
  killGraceMs?: number;
  /**
   * Silence tolerated BEFORE `system/init`. `claude` writes nothing to stdout while it connects the MCP
   * servers (up to `MCP_TIMEOUT` each, in parallel), so the regular idle clock would kill a slow start that
   * would still succeed. Default: the MCP connection deadline plus 60 s (150 s), never less than the request's
   * `idleMs`.
   */
  startupGraceMs?: number;
  /** Where to write the temporary `--mcp-config` (0600). Default: `os.tmpdir()`. */
  runtimeDir?: string;
  /**
   * Account folder of this runner (the child's `CLAUDE_CONFIG_DIR`, injected after the environment is scrubbed).
   * Missing or `null` = the account in `~/.claude`.
   */
  claudeConfigDir?: string | null;
  /**
   * Model provider of this runner (where `claude` sends inference, credential and model). Missing = the
   * Anthropic account of `claudeConfigDir`.
   */
  provider?: ModelProvider;
  /** Previous session total, when the request does not carry it. */
  previousCostTotal?: (sessionId: string) => number | undefined | Promise<number | undefined>;
  /** Diagnostics without user content: stderr tail, exit code and signal. */
  onDiagnostic?: (d: {
    runId: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
    state: StreamState;
  }) => void;
}

const STDERR_TAIL_BYTES = 4096;
const BLOCKING_RATE_LIMIT = /reject|block|exceed|limit/i;
const AUTH_TEXT = /not logged in|please run \/login|\/login|invalid api key|authentication/i;
const LIMIT_TEXT = /usage limit|limit reached|rate limit|out of (extra )?usage/i;

function emptyResult(req: ClaudeRunRequest, failure: Failure): ClaudeRunResult {
  return {
    ok: false,
    text: "",
    sessionId: req.sessionId,
    numTurns: 0,
    costUsdDelta: 0,
    costUsdTotal: 0,
    permissionDenials: [],
    failure,
  };
}

/** Maps the end of the run to a failure. Pure, for direct testing. */
export function mapFailure(
  state: StreamState,
  exit: { code: number | null; signal: NodeJS.Signals | null },
): { failure: Failure; usageLimitResetsAt?: number } | null {
  const result = state.result;
  const limitBlocked = state.rateLimit !== null && BLOCKING_RATE_LIMIT.test(state.rateLimit.status);
  const resets = state.rateLimit?.resetsAt ?? undefined;
  if (result) {
    if (
      !result.isError &&
      result.subtype !== "error_max_turns" &&
      result.subtype !== "error_max_budget_usd"
    ) {
      return null;
    }
    if (result.subtype === "error_max_turns" || result.terminalReason === "max_turns")
      return { failure: "max_turns" };
    if (result.subtype === "error_max_budget_usd" || result.terminalReason === "max_budget")
      return { failure: "budget" };
    if (state.authenticationFailed || result.apiErrorStatus === 401 || AUTH_TEXT.test(result.text)) {
      return { failure: "not_logged_in" };
    }
    if (limitBlocked || result.apiErrorStatus === 429 || LIMIT_TEXT.test(result.text)) {
      return { failure: "usage_limit", ...(resets !== undefined ? { usageLimitResetsAt: resets } : {}) };
    }
    return { failure: "api_error" };
  }
  if (state.authenticationFailed) return { failure: "not_logged_in" };
  if (limitBlocked)
    return { failure: "usage_limit", ...(resets !== undefined ? { usageLimitResetsAt: resets } : {}) };
  if (exit.code !== 0) return { failure: "exit_nonzero" };
  return { failure: "parse_error" };
}

function toResult(
  req: ClaudeRunRequest,
  parsed: ParsedResult | null,
  previousTotal: number,
  failure?: { failure: Failure; usageLimitResetsAt?: number },
): ClaudeRunResult {
  const total = parsed?.totalCostUsd ?? 0;
  const out: ClaudeRunResult = {
    ok: failure === undefined,
    text: parsed?.text ?? "",
    sessionId: parsed?.sessionId ?? req.sessionId,
    numTurns: parsed?.numTurns ?? 0,
    // Total minus the previous one; never negative (session recreated or total reset).
    costUsdDelta: parsed ? Math.max(0, total - previousTotal) : 0,
    costUsdTotal: total,
    permissionDenials: parsed?.permissionDenials ?? [],
  };
  if (parsed?.contextPercent != null) out.contextPercent = parsed.contextPercent;
  if (failure) out.failure = failure.failure;
  if (failure?.usageLimitResetsAt !== undefined) out.usageLimitResetsAt = failure.usageLimitResetsAt;
  return out;
}

/**
 * Signals the child's process group (it is the leader via `detached`) to reach Bash, MCP servers and any
 * grandchild `claude` launched. Falls back to the pid itself if the group no longer exists.
 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

/**
 * The provider saw the failure on its side (upstream HTTP status): it wins over the generic failure `claude`
 * reported (for example `api_error` from a gateway 429 becomes `usage_limit`, and the queue moves on to the
 * next account).
 */
/**
 * `claude` failures that come from the API (what the gateway saw is more precise). The others (`max_turns`,
 * `budget`, deadlines, cancellation, tools) belong to the run itself and stay as they are, even if the gateway
 * saw an error earlier.
 */
const API_FAILURES: ReadonlySet<ClaudeRunResult["failure"]> = new Set([
  "api_error",
  "usage_limit",
  "not_logged_in",
]);

function withProviderFailure(result: ClaudeRunResult, launch: ProviderLaunch): ClaudeRunResult {
  if (result.ok) return result;
  if (!API_FAILURES.has(result.failure)) return result;
  const seen = launch.failure();
  if (seen === null) return result;
  return {
    ...result,
    failure: seen.failure,
    ...(seen.usageLimitResetsAt !== undefined ? { usageLimitResetsAt: seen.usageLimitResetsAt } : {}),
  };
}

export class SpawnClaudeRunner implements ClaudeRunner {
  private readonly clock: Clock;
  private readonly killGraceMs: number;
  private readonly startupGraceMs: number;
  private readonly provider: ModelProvider;

  constructor(private readonly opts: ClaudeRunnerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.killGraceMs = opts.killGraceMs ?? 5000;
    this.startupGraceMs = opts.startupGraceMs ?? MCP_CONNECT_TIMEOUT_MS + STARTUP_MARGIN_MS;
    this.provider = opts.provider ?? new AnthropicProvider(opts.claudeConfigDir ?? null);
  }

  async run(req: RunnerRequest): Promise<ClaudeRunResult> {
    // Validation does not depend on the `--mcp-config` path: it runs before any file is created.
    if (validateArgv(this.buildArgv(req, ""), req.profile.kind) !== null)
      return emptyResult(req, "spawn_error");
    if (req.signal.aborted) return emptyResult(req, "killed");
    if (!(await isDirectory(req.cwd))) return emptyResult(req, "spawn_error");

    let prepared: ProviderPrepareResult;
    try {
      prepared = await this.provider.prepare({
        runId: req.runId,
        taskClass: req.taskClass,
        signal: req.signal,
      });
    } catch {
      // A provider that throws does not break the turn: the entry becomes unavailable and the queue moves on to the next one.
      return emptyResult(req, "backend_unavailable");
    }
    if (!prepared.ok) {
      const failed = emptyResult(req, prepared.failure);
      return prepared.usageLimitResetsAt === undefined
        ? failed
        : { ...failed, usageLimitResetsAt: prepared.usageLimitResetsAt };
    }
    const launch = prepared.launch;
    try {
      return withProviderFailure(await this.runPrepared(req, launch), launch);
    } finally {
      await launch.release();
    }
  }

  private async runPrepared(req: RunnerRequest, launch: ProviderLaunch): Promise<ClaudeRunResult> {
    // The daemon default is `<state>/runtime` (0700): it sits inside the directory that the sandbox and the
    // read rules deny to the child, so the `mcp.json` holding the run token is not readable by its Bash.
    const base = this.opts.runtimeDir ?? tmpdir();
    await mkdir(base, { recursive: true, mode: 0o700 });
    const runtime = await mkdtemp(join(base, "wa-claude-"));
    try {
      const mcpPath = join(runtime, "mcp.json");
      const permission = req.permissionServer ?? this.opts.permissionServer;
      const mcp = buildMcpConfig(req.profile.kind, {
        ...(req.mcpConfig ? { wa: req.mcpConfig.wa } : {}),
        ...(req.mcpConfig?.cca ? { cca: req.mcpConfig.cca } : {}),
        ...(permission ? { permission } : {}),
        ...(req.notifyServer ? { notify: req.notifyServer } : {}),
        // The browser is only included if the profile also granted its tools (`auto` session).
        ...(req.browserServer && profileGrantsBrowser(req.profile) ? { browser: req.browserServer } : {}),
      });
      // The group gets only the daemon browser (HTTP MCP); the 0600 file holds the run token.
      const config = req.profile.kind === "group" ? buildGroupBrowserConfig(req.groupBrowser) : mcp;
      await writeFile(mcpPath, JSON.stringify(config), { mode: 0o600 });
      const full = this.buildArgv(req, mcpPath, launch);
      const previous = await this.previousTotal(req);
      // An assistant run with the `wa` server needs it and `wa-perm` connected; without them the model answers
      // with no tool at all (the call would come out as plain text to the owner). Runs without tools (card,
      // voice correction) and delegated runs are not covered by this rule.
      const required =
        req.profile.kind === "assistant" && mcp.mcpServers.wa
          ? // The account switcher is a convenience: a run does not die because `cca mcp` did not start.
            Object.keys(mcp.mcpServers).filter((name) => name !== CCA_MCP_SERVER_NAME)
          : req.profile.kind === "group" && req.groupBrowser
            ? [GROUP_BROWSER_SERVER_NAME]
            : [];
      return await this.execute(req, full, previous, required, launch);
    } finally {
      await rm(runtime, { recursive: true, force: true });
    }
  }

  private async previousTotal(req: RunnerRequest): Promise<number> {
    if (typeof req.previousCostUsdTotal === "number") return req.previousCostUsdTotal;
    const fromHook = await this.opts.previousCostTotal?.(req.sessionId);
    return typeof fromHook === "number" ? fromHook : 0;
  }

  /** Full argv; `--mcp-config` points to a 0600 file (the run token stays out of `ps`). */
  private buildArgv(req: RunnerRequest, mcpPath: string, launch?: ProviderLaunch): string[] {
    const profileArgv = withExtraAllowedTools(req.profile.argv, req.extraAllowedTools);
    const argv = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      // Partial messages only for a caller that shows the text while it is written (the web chat); the rest keep the
      // flags they always had.
      ...(req.onTextDelta ? ["--include-partial-messages"] : []),
      ...(launch ? withProviderModel(profileArgv, launch) : profileArgv),
    ];
    // With an image, the turn goes as one stream-json message (text + image blocks), measured on claude 2.1.331.
    if (req.images && req.images.length > 0) argv.push("--input-format", "stream-json");
    argv.push("--settings", JSON.stringify(req.profile.settings));
    argv.push("--mcp-config", mcpPath);
    argv.push(req.resume ? "--resume" : "--session-id", req.sessionId);
    if (req.resume && req.forkSession) argv.push("--fork-session");
    argv.push("--max-turns", String(req.limits.maxTurns));
    if (req.limits.maxBudgetUsd !== null) argv.push("--max-budget-usd", String(req.limits.maxBudgetUsd));
    return argv;
  }

  private execute(
    req: RunnerRequest,
    claudeArgs: string[],
    previousTotal: number,
    requiredServers: readonly string[] = [],
    launch: ProviderLaunch,
  ): Promise<ClaudeRunResult> {
    return new Promise<ClaudeRunResult>((resolve) => {
      /** `system/init` has arrived (the conversation opened, the MCP servers were already tried). */
      let initSeen = false;
      /** Pending approval requests: the idle clock does not count while the owner decides. */
      const pendingApprovals = new Set<string>();
      let child: ChildProcess;
      let killReason: Failure | null = null;
      let settled = false;
      let stderrTail = "";
      let cancelIdle: (() => void) | null = null;
      let cancelWall: (() => void) | null = null;
      let cancelGrace: (() => void) | null = null;

      const finish = (result: ClaudeRunResult): void => {
        if (settled) return;
        settled = true;
        cancelIdle?.();
        cancelWall?.();
        cancelGrace?.();
        req.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const kill = (reason: Failure): void => {
        if (killReason !== null || settled) return;
        killReason = reason;
        cancelIdle?.();
        killGroup(child.pid, "SIGINT");
        cancelGrace = this.clock.setTimer(() => killGroup(child.pid, "SIGKILL"), this.killGraceMs);
      };

      const armIdle = (): void => {
        cancelIdle?.();
        cancelIdle = null;
        if (pendingApprovals.size > 0 || killReason !== null || settled) return;
        if (req.limits.idleMs <= 0) return;
        // Before `init`, `claude` is connecting the MCP servers silently; the deadline is the startup one.
        const waitMs = initSeen ? req.limits.idleMs : Math.max(req.limits.idleMs, this.startupGraceMs);
        cancelIdle = this.clock.setTimer(() => {
          // The owner may be deciding: the silence of a pending request is not idleness.
          if (safePending(req.approvalPending)) armIdle();
          else kill(initSeen ? "idle_timeout" : "startup_timeout");
        }, waitMs);
      };

      const onAbort = (): void => kill("killed");
      const forward = (e: ClaudeEvent): void => {
        if (e.type === "init") {
          initSeen = true;
          // Without `wa`/`wa-perm` the model has no tools at all; stop before it answers.
          if (unavailableMcpServers(e.mcpServers, requiredServers).length > 0) kill("tools_unavailable");
        }
        if (e.type === "tool_use" && e.name === PERMISSION_TOOL) pendingApprovals.add(e.toolUseId);
        if (e.type === "tool_result") pendingApprovals.delete(e.toolUseId);
        try {
          req.onEvent?.(e);
        } catch {
          // A consumer must not break the runner.
        }
      };
      const streaming = new StreamParser(forward, (delta) => req.onTextDelta?.(delta));

      try {
        child = spawn(this.opts.command, [...(this.opts.commandPrefixArgs ?? []), ...claudeArgs], {
          cwd: req.cwd,
          env: withProviderEnv(req.profile.env, launch.env),
          stdio: ["pipe", "pipe", "pipe"],
          // Leader of its own group: termination kills the whole group, leaving no orphan grandchildren.
          detached: true,
        });
      } catch {
        finish(emptyResult(req, "spawn_error"));
        return;
      }

      if (child.pid !== undefined) {
        try {
          req.onSpawn?.(child.pid);
        } catch {
          // A consumer must not break the runner.
        }
      }
      child.once("error", (err: NodeJS.ErrnoException) => {
        finish(emptyResult(req, err.code === "ENOENT" ? "binary_missing" : "spawn_error"));
      });
      child.stdin?.on("error", () => {
        // EPIPE if the child died before reading the prompt: `close` decides the result.
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        streaming.feed(chunk);
        armIdle();
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
        armIdle();
      });
      // A grandchild that inherited stdout would hold `close` open; on the leader's `exit` the whole group is already swept.
      child.once("exit", () => killGroup(child.pid, "SIGKILL"));
      child.once("close", (code, signal) => {
        // Sweep: no grandchild outlives the direct child (`close` reaps the leader; the group goes away).
        killGroup(child.pid, "SIGKILL");
        streaming.end();
        this.opts.onDiagnostic?.({
          runId: req.runId,
          exitCode: code,
          signal,
          stderrTail,
          state: streaming.state,
        });
        const state = streaming.state;
        if (killReason !== null) {
          finish(toResult(req, null, previousTotal, { failure: killReason }));
          return;
        }
        const failure = mapFailure(state, { code, signal });
        finish(toResult(req, state.result, previousTotal, failure ?? undefined));
      });

      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.limits.wallClockMs > 0) {
        cancelWall = this.clock.setTimer(() => kill("timeout"), req.limits.wallClockMs);
      }
      armIdle();
      child.stdin?.end(stdinPayload(req));
    });
  }
}

/**
 * What goes to stdin. Without an image, the plain prompt. With images, ONE stream-json line carrying the user
 * message: the turn text first and the images in the order the prompt numbers them ("image 1", ...).
 */
export function stdinPayload(req: Pick<ClaudeRunRequest, "prompt" | "images">): string {
  if (!req.images || req.images.length === 0) return req.prompt;
  const content = [
    { type: "text", text: req.prompt },
    ...req.images.map((image) => ({
      type: "image",
      source: { type: "base64", media_type: image.mediaType, data: image.data },
    })),
  ];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

function safePending(check: (() => boolean) | undefined): boolean {
  try {
    return check?.() === true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
