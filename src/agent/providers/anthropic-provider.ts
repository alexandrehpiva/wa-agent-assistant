/**
 * `anthropic` provider: the owner's Claude Code account (the plain `claude-cli` backend). The launch only sets the
 * account's `CLAUDE_CONFIG_DIR` (nothing for `~/.claude`), the profile's model, and all the capabilities of the
 * Anthropic API.
 */
import { existsSync } from "node:fs";
import {
  ANTHROPIC_CAPABILITIES,
  type ModelProvider,
  type ProviderPrepareResult,
  staticLaunch,
} from "../../core/model-provider.js";

export class AnthropicProvider implements ModelProvider {
  readonly kind = "anthropic" as const;
  readonly displayName = "Claude Code";
  readonly capabilities = ANTHROPIC_CAPABILITIES;

  /** `configDir: null` = the `~/.claude` account. */
  constructor(
    private readonly configDir: string | null,
    private readonly pathExists: (path: string) => boolean = existsSync,
  ) {}

  get loginHint(): string {
    return "claude auth login";
  }

  /** Account folder missing: there is no login to use, and running `claude` there would only create an empty account. */
  needsLogin(): boolean {
    return this.configDir !== null && !this.pathExists(this.configDir);
  }

  async prepare(): Promise<ProviderPrepareResult> {
    return {
      ok: true,
      launch: staticLaunch(this.configDir === null ? {} : { CLAUDE_CONFIG_DIR: this.configDir }),
    };
  }
}
