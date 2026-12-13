/**
 * Runner for the Cursor Agent CLI (`agent -p`).
 * - Without `mcpConfig.wa` (`aux-no-tools`): `--mode ask`, no MCP, no `--force` (text only).
 * - With `mcpConfig.wa` (`assistant-turn`): writes `.cursor/mcp.json` in the workDir with the `wa` server of
 *   the assistant profile (run token) and starts with `--approve-mcps --sandbox enabled`, WITHOUT `--force`:
 *   `agent` has no deny rules equivalent to the assistant profile (verified), so WhatsApp text never runs
 *   with an unrestricted shell. The file holding the token is deleted at the end of the run, also on error.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClaudeEvent,
  type ClaudeRunner,
  type ClaudeRunRequest,
  type ClaudeRunResult,
  type Clock,
  systemClock,
} from "../../core/agent-ports.js";
import { mapFailure, type RunnerRequest } from "./claude-runner.js";
import { scrubEnv } from "./launch-profile.js";
import { StreamParser, type StreamState } from "./stream-parser.js";

type Failure = NonNullable<ClaudeRunResult["failure"]>;

const STDERR_TAIL_BYTES = 4096;
const STARTUP_GRACE_MS = 60_000;
const CREATE_CHAT_TIMEOUT_MS = 30_000;
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * `agent` does not document exit codes. Only when there was NO `result` event and the process exited with an
 * error does stderr (tool output, never model text) tell whether it was a login or a limit problem.
 */
const AGENT_STDERR_NOT_LOGGED_IN = /not logged in/i;
const AGENT_STDERR_LIMIT = /usage limit|rate limit|quota/i;

export interface AgentCliRunnerOptions {
  command: string;
  commandPrefixArgs?: readonly string[];
  workDir: string;
  model?: string | null;
  clock?: Clock;
  killGraceMs?: number;
  startupGraceMs?: number;
  onDiagnostic?: (d: {
    runId: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
    state: StreamState;
  }) => void;
}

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

function mapAgentFailure(
  state: StreamState,
  exit: { code: number | null; signal: NodeJS.Signals | null },
  stderrTail: string,
): { failure: Failure; usageLimitResetsAt?: number } | null {
  // A successful `result` always wins: neither stderr nor the reply text overrides it.
  const base = mapFailure(state, exit);
  if (state.result !== null) return base;
  if (exit.code !== 0 && !state.authenticationFailed) {
    if (AGENT_STDERR_NOT_LOGGED_IN.test(stderrTail)) return { failure: "not_logged_in" };
    if (AGENT_STDERR_LIMIT.test(stderrTail)) return { failure: "usage_limit" };
  }
  if (base) return base;
  if (state.apiKeySource !== null && state.apiKeySource !== "login") return { failure: "not_logged_in" };
  return null;
}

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

/** assistant-turn carries `mcpConfig.wa`; aux runs are text only. */
export function agentCliUsesWaTools(req: Pick<ClaudeRunRequest, "mcpConfig">): boolean {
  return req.mcpConfig?.wa !== undefined;
}

export function buildAgentCliArgv(
  req: Pick<ClaudeRunRequest, "mcpConfig">,
  opts: { workDir: string; model?: string | null; chatId: string },
): string[] {
  const withTools = agentCliUsesWaTools(req);
  const argv = ["-p", "--output-format", "stream-json", "--trust", "--workspace", opts.workDir];
  if (withTools) {
    // Never `--force` with WhatsApp text; sandbox explicitly enabled.
    argv.push("--approve-mcps", "--sandbox", "enabled");
  } else {
    argv.push("--mode", "ask");
  }
  if (opts.model) argv.push("--model", opts.model);
  argv.push("--resume", opts.chatId);
  return argv;
}

/** JSON the Cursor Agent reads from `<workDir>/.cursor/mcp.json` (only the run's `wa` server). */
export function assistantWaMcpFileContents(wa: NonNullable<ClaudeRunRequest["mcpConfig"]>["wa"]): string {
  return `${JSON.stringify(
    {
      mcpServers: {
        wa: {
          command: wa.command,
          args: wa.args,
          env: wa.env,
        },
      },
    },
    null,
    2,
  )}\n`;
}

export class SpawnAgentCliRunner implements ClaudeRunner {
  private readonly clock: Clock;
  private readonly killGraceMs: number;
  private readonly startupGraceMs: number;

  constructor(private readonly opts: AgentCliRunnerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.killGraceMs = opts.killGraceMs ?? 5000;
    this.startupGraceMs = opts.startupGraceMs ?? STARTUP_GRACE_MS;
  }

  async run(req: RunnerRequest): Promise<ClaudeRunResult> {
    if (req.signal.aborted) return emptyResult(req, "killed");
    if (req.images && req.images.length > 0) return emptyResult(req, "spawn_error");
    if (!(await ensureWorkDir0700(this.opts.workDir))) return emptyResult(req, "spawn_error");

    const mcpPath = join(this.opts.workDir, ".cursor", "mcp.json");
    // A leftover from a previous run (daemon crash) never applies to this run.
    await rm(mcpPath, { force: true }).catch(() => undefined);
    try {
      if (req.mcpConfig?.wa) {
        try {
          await writeAssistantWaMcp(this.opts.workDir, req.mcpConfig.wa);
        } catch {
          return emptyResult(req, "spawn_error");
        }
      }

      // `--resume` only for a chat `agent` already knows; a new conversation gets an id from `agent create-chat`.
      let chatId = req.sessionId;
      if (!req.resume) {
        const created = await this.createChat(req);
        if (created === null) return emptyResult(req, "spawn_error");
        chatId = created;
      }
      const previous = typeof req.previousCostUsdTotal === "number" ? req.previousCostUsdTotal : 0;
      return await this.execute(
        { ...req, sessionId: chatId },
        buildAgentCliArgv(req, { workDir: this.opts.workDir, model: this.opts.model, chatId }),
        previous,
      );
    } finally {
      await rm(mcpPath, { force: true }).catch(() => undefined);
    }
  }

  /** `agent create-chat` (listed in `--help`): returns the new chat id or `null` on failure. */
  private createChat(req: RunnerRequest): Promise<string | null> {
    return new Promise((resolve) => {
      let done = false;
      let out = "";
      let child: ChildProcess;
      const end = (id: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(id);
      };
      const timer = setTimeout(() => {
        killGroup(child?.pid, "SIGKILL");
        end(null);
      }, CREATE_CHAT_TIMEOUT_MS);
      try {
        child = spawn(this.opts.command, [...(this.opts.commandPrefixArgs ?? []), "create-chat"], {
          cwd: this.opts.workDir,
          env: scrubEnv(req.profile.env),
          stdio: ["ignore", "pipe", "ignore"],
          detached: true,
        });
      } catch {
        end(null);
        return;
      }
      child.once("error", () => end(null));
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        out += chunk;
      });
      child.once("close", (code) => {
        const id = out
          .trim()
          .split(/\s+/)
          .find((token) => CHAT_ID.test(token));
        end(code === 0 && id ? id.toLowerCase() : null);
      });
    });
  }

  private execute(req: RunnerRequest, agentArgs: string[], previousTotal: number): Promise<ClaudeRunResult> {
    return new Promise<ClaudeRunResult>((resolve) => {
      let initSeen = false;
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
        if (killReason !== null || settled) return;
        if (req.limits.idleMs <= 0) return;
        const waitMs = initSeen ? req.limits.idleMs : Math.max(req.limits.idleMs, this.startupGraceMs);
        cancelIdle = this.clock.setTimer(() => kill(initSeen ? "idle_timeout" : "startup_timeout"), waitMs);
      };

      const onAbort = (): void => kill("killed");
      const forward = (e: ClaudeEvent): void => {
        if (e.type === "init") initSeen = true;
        try {
          req.onEvent?.(e);
        } catch {
          // a faulty consumer does not break the runner
        }
      };
      const streaming = new StreamParser(forward, (delta) => req.onTextDelta?.(delta));
      const env = scrubEnv(req.profile.env);

      try {
        child = spawn(this.opts.command, [...(this.opts.commandPrefixArgs ?? []), ...agentArgs], {
          cwd: this.opts.workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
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
          // a faulty consumer does not break the runner
        }
      }
      child.once("error", (err: NodeJS.ErrnoException) => {
        finish(emptyResult(req, err.code === "ENOENT" ? "binary_missing" : "spawn_error"));
      });
      child.stdin?.on("error", () => undefined);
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
      child.once("exit", () => killGroup(child.pid, "SIGKILL"));
      child.once("close", (code, signal) => {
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
          finish({
            ok: false,
            text: "",
            sessionId: req.sessionId,
            numTurns: 0,
            costUsdDelta: 0,
            costUsdTotal: previousTotal,
            permissionDenials: [],
            failure: killReason,
          });
          return;
        }
        const failure = mapAgentFailure(state, { code, signal }, stderrTail);
        const parsed = state.result;
        const total = parsed?.totalCostUsd ?? 0;
        finish({
          ok: failure == null && parsed !== null && !parsed.isError,
          text: parsed?.text ?? "",
          sessionId: parsed?.sessionId ?? req.sessionId,
          numTurns: parsed?.numTurns ?? (parsed ? 1 : 0),
          costUsdDelta: parsed ? Math.max(0, total - previousTotal) : 0,
          costUsdTotal: total,
          permissionDenials: parsed?.permissionDenials ?? [],
          ...(parsed?.contextPercent != null ? { contextPercent: parsed.contextPercent } : {}),
          ...(failure
            ? {
                failure: failure.failure,
                ...(failure.usageLimitResetsAt !== undefined
                  ? { usageLimitResetsAt: failure.usageLimitResetsAt }
                  : {}),
              }
            : {}),
        });
      });

      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.limits.wallClockMs > 0) {
        cancelWall = this.clock.setTimer(() => kill("timeout"), req.limits.wallClockMs);
      }
      armIdle();
      child.stdin?.end(req.prompt);
    });
  }
}

async function writeAssistantWaMcp(
  workDir: string,
  wa: NonNullable<ClaudeRunRequest["mcpConfig"]>["wa"],
): Promise<void> {
  const dir = join(workDir, ".cursor");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "mcp.json"), assistantWaMcpFileContents(wa), { mode: 0o600 });
}

/** Creates the directory or enforces 0700: `mkdir` does not adjust permissions if the folder already exists. */
async function ensureWorkDir0700(path: string): Promise<boolean> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
