/**
 * Model provider of the single harness. The harness is always the `claude` CLI with the assistant's launch profile;
 * the provider only says where `claude` sends inference, with which credential and which model, and declares what
 * the model behind it actually receives. No provider builds argv, picks a tool or decides permission.
 */
import type { ClaudeRunResult, TaskClass } from "./agent-ports.js";

/** Provider kinds of the queue (the `kind` of the `assistant.backends` entry that runs through the Claude harness). */
export const MODEL_PROVIDER_KINDS = ["anthropic", "ninerouter"] as const;
export type ModelProviderKind = (typeof MODEL_PROVIDER_KINDS)[number];

/** What the model behind the provider receives; visible in the doctor and in `/usage`, never silently ignored. */
export interface ProviderCapabilities {
  /** `native`: `system` arrives as a system instruction; `folded`: the gateway or upstream pastes it into the user text. */
  systemPrompt: "native" | "folded";
  /** `native`: tool_use of the Messages API; `translated`: the gateway translates it to the upstream format. */
  toolUse: "native" | "translated";
  parallelToolCalls: boolean;
  images: boolean;
  /** Anthropic server tools (WebSearch). Without them the group profile, which depends on them, does not run here. */
  anthropicServerTools: boolean;
  /** The stream reports cost in dollars; without it the daily budget does not count this provider. */
  reportsCost: boolean;
  usageProbe: "claude-usage" | "none";
}

/** Capabilities of the Anthropic API through the owner's account (the regular `claude` CLI). */
export const ANTHROPIC_CAPABILITIES: ProviderCapabilities = Object.freeze({
  systemPrompt: "native",
  toolUse: "native",
  parallelToolCalls: true,
  images: true,
  anthropicServerTools: true,
  reportsCost: true,
  usageProbe: "claude-usage",
});

/** Conservative gateway default: only what holds for any upstream; the config may declare more. */
export const GATEWAY_DEFAULT_CAPABILITIES: ProviderCapabilities = Object.freeze({
  systemPrompt: "folded",
  toolUse: "translated",
  parallelToolCalls: false,
  images: false,
  anthropicServerTools: false,
  reportsCost: false,
  usageProbe: "none",
});

/**
 * The only environment variables a provider may put on the child. The runner injects them AFTER cleaning the
 * profile's environment; in the profile and in `extraEnv` they remain forbidden.
 */
export const PROVIDER_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
] as const;
export type ProviderEnvKey = (typeof PROVIDER_ENV_KEYS)[number];

type Failure = NonNullable<ClaudeRunResult["failure"]>;

/** Run failure decided by the provider from what it saw (upstream HTTP status), never from free text. */
export interface ProviderFailure {
  failure: Failure;
  /** Epoch in seconds, like Claude's `resetsAt`. */
  usageLimitResetsAt?: number;
}

/** What changes per provider in a run, and nothing else. */
export interface ProviderLaunch {
  env: Readonly<Partial<Record<ProviderEnvKey, string>>>;
  /** Replaces the value of `--model`; `null` keeps the profile's. */
  model: string | null;
  /** `keep` keeps the profile's `--fallback-model`; `null` removes it (the provider does not serve the fallback model). */
  fallbackModel: string | null | "keep";
  /** Failure the provider saw on its side (for example, 9router returned 429). `null` = nothing to add. */
  failure(): ProviderFailure | null;
  /** Revokes the run token and cleans up what `prepare` created. Idempotent. */
  release(): Promise<void>;
}

export type ProviderPrepareResult = { ok: true; launch: ProviderLaunch } | ({ ok: false } & ProviderFailure);

export interface ModelProvider {
  readonly kind: ModelProviderKind;
  /** How it appears to the owner ("Claude Code", "9router"). */
  readonly displayName: string;
  /** What the owner does to log in ("claude auth login", "wa 9router key set"). */
  readonly loginHint: string;
  readonly capabilities: ProviderCapabilities;
  /** Without running anything, it is already known that login is missing (absent folder, absent key). */
  needsLogin(): boolean;
  prepare(run: {
    runId: string;
    taskClass: TaskClass | undefined;
    signal: AbortSignal;
  }): Promise<ProviderPrepareResult>;
}

/** Launch with nothing on the provider side (only environment and model). */
export function staticLaunch(
  env: ProviderLaunch["env"],
  model: string | null = null,
  fallbackModel: ProviderLaunch["fallbackModel"] = "keep",
): ProviderLaunch {
  return { env, model, fallbackModel, failure: () => null, release: async () => {} };
}
