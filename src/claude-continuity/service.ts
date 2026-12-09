/**
 * Claude Code session continuity through the `claude-session` CLI.
 */
import { homedir } from "node:os";
import path from "node:path";
import { WaError } from "../core/types.js";
import { checkClaudeContinuityGates } from "./gates.js";
import { resolveClaudeJsonlPath } from "./resolve-path.js";
import {
  backupJsonl,
  type ClaudeSessionCliPorts,
  parseLeafOutput,
  parseSessionJson,
  realClaudeSessionPorts,
  runClaudeSession,
} from "./runner.js";

export interface ClaudeContinuityDeps {
  resolveJsonlPath?: (sessionId: string) => Promise<string>;
  /** The `~/.claude` folder (or CLAUDE_CONFIG_DIR of the main account). */
  claudeDir?: string;
  resolveCommand: () => string;
  sessionsDir?: string;
  ports?: ClaudeSessionCliPorts;
  home?: string;
}

export class ClaudeContinuityService {
  constructor(private readonly deps: ClaudeContinuityDeps) {}

  private ports(): ClaudeSessionCliPorts {
    return this.deps.ports ?? realClaudeSessionPorts(this.deps.resolveCommand());
  }

  private sessionsDir(): string {
    return this.deps.sessionsDir ?? path.join(this.deps.home ?? homedir(), ".claude", "sessions");
  }

  private async jsonlPath(sessionId: string): Promise<string> {
    if (this.deps.resolveJsonlPath) return this.deps.resolveJsonlPath(sessionId);
    const claudeDir = this.deps.claudeDir ?? path.join(this.deps.home ?? homedir(), ".claude");
    return resolveClaudeJsonlPath(claudeDir, sessionId);
  }

  async leaf(sessionId: string): Promise<{ leafUuid: string; stamp: string; jsonlPath: string }> {
    const jsonlPath = await this.jsonlPath(sessionId);
    const { stdout } = await runClaudeSession(this.ports(), ["leaf", jsonlPath]);
    const parsed = parseLeafOutput(stdout);
    return { ...parsed, jsonlPath };
  }

  async check(sessionId: string): Promise<{ ok: boolean; stdout: string }> {
    const jsonlPath = await this.jsonlPath(sessionId);
    const { stdout } = await runClaudeSession(this.ports(), ["check", jsonlPath]);
    // `runClaudeSession` returns only on exit code 0 (the CLI exits with 1 when the chain is broken). With JSON, the
    // `ok` field decides; without JSON, the exit code counts. Never a stray "true" in the output.
    const ok = parseSessionJson(stdout)?.ok !== false;
    return { ok, stdout: stdout.trim().slice(0, 500) };
  }

  async append(input: {
    sessionId: string;
    stamp: string;
    user: string;
    assistant: string;
  }): Promise<{ backupPath: string; checkOk: boolean }> {
    const jsonlPath = await this.jsonlPath(input.sessionId);
    const gate = await checkClaudeContinuityGates({
      jsonlPath,
      sessionId: input.sessionId,
      sessionsDir: this.sessionsDir(),
    });
    if (!gate.ok) {
      const tip =
        "Close the Claude Code client for this session (quit the VS Code tab or call wa_editor_quit_vscode), then retry.";
      throw new WaError(
        "RATE_LIMITED",
        gate.reason === "jsonl_open"
          ? `jsonl is open by pid(s) ${gate.pids.join(", ")}. ${tip}`
          : `live Claude client pid(s) ${gate.pids.join(", ")}. ${tip}`,
      );
    }
    const backupPath = await backupJsonl(jsonlPath);
    await runClaudeSession(this.ports(), [
      "append",
      jsonlPath,
      "--stamp",
      input.stamp,
      "--user",
      input.user,
      "--assistant",
      input.assistant,
    ]);
    const checked = await this.check(input.sessionId);
    if (!checked.ok) {
      throw new WaError("INTERNAL", `claude-session check failed after append: ${checked.stdout}`);
    }
    return { backupPath, checkOk: true };
  }
}
