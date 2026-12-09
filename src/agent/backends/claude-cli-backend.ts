/**
 * A queue entry that runs through the single harness (`claude` with the assistant profile). An Anthropic account is a
 * config folder (`CLAUDE_CONFIG_DIR`); a gateway (9router) is another provider. The same `SpawnClaudeRunner` always
 * does the running; the provider only changes environment, credential and model.
 */
import { existsSync } from "node:fs";
import type { ClaudeRunResult } from "../../core/agent-ports.js";
import type { ModelProvider } from "../../core/model-provider.js";
import type { ClaudeCliBackendSpec } from "../../policy/assistant-config-schema.js";
import { AnthropicProvider } from "../providers/anthropic-provider.js";
import { type ClaudeRunnerOptions, type RunnerRequest, SpawnClaudeRunner } from "../runner/claude-runner.js";
import type { AccountBackend } from "./router.js";

/** Queue backend that runs the Claude harness with a model provider. */
export class ClaudeHarnessBackend implements AccountBackend {
  private readonly runner: SpawnClaudeRunner;

  constructor(
    readonly provider: ModelProvider,
    options: Omit<ClaudeRunnerOptions, "claudeConfigDir" | "provider">,
  ) {
    this.runner = new SpawnClaudeRunner({ ...options, provider });
  }

  async run(req: RunnerRequest): Promise<ClaudeRunResult> {
    const result = await this.runner.run(req);
    // The cost `claude` computes comes from Anthropic's price table by model name; on a provider that does not report
    // cost (9router) that number is not real spend and must not count toward the daily cap.
    if (this.provider.capabilities.reportsCost) return result;
    return { ...result, costUsdDelta: 0 };
  }

  needsLogin(): boolean {
    return this.provider.needsLogin();
  }
}

/** The Anthropic account of a folder (the plain `claude-cli` backend). */
export class ClaudeCliBackend extends ClaudeHarnessBackend {
  constructor(
    readonly spec: ClaudeCliBackendSpec,
    options: Omit<ClaudeRunnerOptions, "claudeConfigDir" | "provider">,
    pathExists: (path: string) => boolean = existsSync,
  ) {
    super(new AnthropicProvider(spec.configDir, pathExists), options);
  }
}
