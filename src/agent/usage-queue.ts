/**
 * `/usage` covers every backend of the approved queue. `claude-cli` accounts use `claude -p /usage` per config
 * folder; `agent-cli`, `openai-http` and the gateway providers of the single harness (`ninerouter`) have no safe
 * quota probe, so they only report the doctor state, the capabilities and the assistant's local spend, without
 * inventing a provider limit.
 */
import { join } from "node:path";
import type { Clock } from "../core/agent-ports.js";
import {
  accountOf,
  type BackendSpec,
  isAgentCliBackend,
  isClaudeCliBackend,
  isGatewayBackend,
  isNineRouterBackend,
  isOpenAiHttpBackend,
} from "../policy/assistant-config-schema.js";
import type { OpenAiKeyProbe } from "./backend-login-probe.js";
import { type BackendLoginProbe, probeBackendLogin } from "./backend-login-probe.js";
import { formatLocal } from "./daemon-state.js";
import { capabilityWords, describeBackend } from "./providers/provider-description.js";
import { buildChildEnv, withAccountConfigDir } from "./runner/launch-profile.js";
import type { BackendStateRecord } from "./store/agent-store.js";
import { createUsageProbe, type ExecText, formatUsage, parseUsage } from "./usage-probe.js";

export interface QueueUsageProbeOptions {
  backends: readonly BackendSpec[];
  command: string | null;
  agentCommand: string | null;
  home: string;
  parentEnv: NodeJS.ProcessEnv;
  stateDir: string;
  clock: Clock;
  backendStates: () => readonly BackendStateRecord[];
  assistantUsage?: () => { spentUsd: number; runsLastHour: number };
  nineRouterKeychain?: OpenAiKeyProbe;
  /** Replaces the `execFile` of each per-account `claude -p /usage` (tests). */
  exec?: ExecText;
}

function stateFor(spec: BackendSpec, states: readonly BackendStateRecord[]): BackendStateRecord | null {
  return states.find((row) => row.account === accountOf(spec)) ?? null;
}

function blockLine(spec: BackendSpec, state: BackendStateRecord, now: number): string | null {
  if (state.blockedUntil === null || state.blockedUntil <= now) return null;
  const at = formatLocal(state.blockedUntil, now);
  if (state.blockReason === "needs_login") {
    return isClaudeCliBackend(spec)
      ? `blocked until ${at} (not logged in on this account)`
      : `blocked until ${at} (not logged in to ${describeBackend(spec).displayName})`;
  }
  if (state.blockReason === "usage_limit_no_reset") {
    return `at the plan usage limit; the daemon tries again after ${at} (the provider gave no return time)`;
  }
  return `blocked until ${at} (plan usage limit)`;
}

function loginLine(spec: BackendSpec, probe: BackendLoginProbe | null): string {
  if (probe === null) return "login: not checked right now";
  if (probe.loggedIn) return "login: ok";
  if (isOpenAiHttpBackend(spec) || isNineRouterBackend(spec))
    return "login: 9router key missing (run `wa 9router key set`)";
  if (isAgentCliBackend(spec)) return "login: needs `agent login`";
  if (!isClaudeCliBackend(spec)) return `login: ${describeBackend(spec).loginWords}`;
  return "login: needs a login on the Mac (`claude auth login` on this account)";
}

function kindTitle(spec: BackendSpec): string {
  return describeBackend(spec).displayName;
}

function claudeProbeEnv(
  options: QueueUsageProbeOptions,
  spec: Extract<BackendSpec, { kind: "claude-cli" }>,
): Record<string, string> {
  return withAccountConfigDir(buildChildEnv(options.parentEnv, {}, options.home), spec.configDir);
}

async function nonClaudeSection(
  spec: BackendSpec,
  state: BackendStateRecord | null,
  login: BackendLoginProbe | null,
  now: number,
): Promise<string> {
  const description = describeBackend(spec);
  const lines = [`*${spec.id}* (${kindTitle(spec)})`];
  if (isGatewayBackend(spec)) {
    lines.push(`model: ${spec.model}`);
    if (description.capabilities) lines.push(`capabilities: ${capabilityWords(description.capabilities)}`);
  }
  lines.push(loginLine(spec, login));
  const block = state ? blockLine(spec, state, now) : null;
  if (block) lines.push(`state: ${block}`);
  else if (login?.loggedIn) lines.push("state: available for the daemon to use");
  else lines.push("state: skipped until there is a login");
  lines.push(
    "Provider quota: the daemon does not read this backend's balance; only what appears above and the assistant's local spend.",
  );
  if (state?.lastFailure) lines.push(`last recorded failure: ${state.lastFailure}`);
  return lines.join("\n");
}

/** Builds the full queue `/usage` text (testable without a subprocess). */
export async function formatQueueUsage(
  options: QueueUsageProbeOptions,
  loginOf: (spec: BackendSpec) => Promise<BackendLoginProbe | null>,
  claudeUsage?: (spec: Extract<BackendSpec, { kind: "claude-cli" }>) => Promise<string>,
): Promise<string> {
  const now = options.clock.now();
  const states = options.backendStates();
  const sections: string[] = [];
  const command = options.command;
  const readClaude =
    claudeUsage ??
    (async (spec: Extract<BackendSpec, { kind: "claude-cli" }>) => {
      if (command === null) return "I could not read the usage: the Claude binary is not configured.";
      const probe = createUsageProbe({
        command,
        cwd: join(options.stateDir, "usage-probe", spec.id),
        env: claudeProbeEnv(options, spec),
        accountLabel: spec.id,
        ...(options.exec ? { exec: options.exec } : {}),
      });
      return probe();
    });

  for (const spec of options.backends) {
    if (isClaudeCliBackend(spec)) {
      if (options.command === null) {
        sections.push(
          `*${spec.id}* (${kindTitle(spec)})\n${loginLine(spec, await loginOf(spec))}\nI could not read the usage: the Claude binary is not configured.`,
        );
        continue;
      }
      const login = await loginOf(spec);
      const header = `*${spec.id}* (${kindTitle(spec)})`;
      const loginHint = login !== null && !login.loggedIn ? loginLine(spec, login) : null;
      const usage = await readClaude(spec);
      const state = stateFor(spec, states);
      const stateNote = state ? blockLine(spec, state, now) : null;
      const body = [
        header,
        ...(loginHint ? [loginHint] : []),
        usage,
        ...(stateNote ? [`State in the daemon: ${stateNote}`] : []),
      ].join("\n");
      sections.push(body);
    } else {
      sections.push(await nonClaudeSection(spec, stateFor(spec, states), await loginOf(spec), now));
    }
  }

  if (sections.length === 0) {
    return "There are no backends in the assistant queue to report usage for.";
  }

  const head = ["Assistant backend usage (without running the model):"];
  const usage = options.assistantUsage?.();
  if (usage !== undefined) {
    head.push(
      `Assistant local spend (last 24 h): US$ ${usage.spentUsd.toFixed(2)}; ${usage.runsLastHour} run(s) in the last hour (daemon limits, not the provider quota).`,
    );
  }
  return [...head, "", ...sections].join("\n");
}

/** Text of the Claude account section, already parsed (tests). */
export function formatClaudeUsageSection(specId: string, output: string): string {
  return formatUsage(parseUsage(output), { accountLabel: specId });
}

/** Creates the function passed to the `CommandRouter` as `usage`. */
export function createQueueUsageProbe(input: {
  backends: () => readonly BackendSpec[];
  command: string | null;
  agentCommand: string | null;
  home: string;
  parentEnv: NodeJS.ProcessEnv;
  stateDir: string;
  clock: Clock;
  backendStates: () => readonly BackendStateRecord[];
  assistantUsage?: () => { spentUsd: number; runsLastHour: number };
  nineRouterKeychain?: OpenAiKeyProbe;
  exec?: ExecText;
}): () => Promise<string> {
  const keychain: OpenAiKeyProbe = input.nineRouterKeychain ?? { exists: () => false };
  const loginOf = async (spec: BackendSpec): Promise<BackendLoginProbe | null> =>
    probeBackendLogin(spec, {
      command: input.command,
      agentCommand: input.agentCommand,
      home: input.home,
      parentEnv: input.parentEnv,
      nineRouterKeychain: keychain,
      ...(input.exec ? { exec: input.exec } : {}),
    });
  return async () => {
    try {
      const { backends, ...rest } = input;
      const options: QueueUsageProbeOptions = {
        ...rest,
        backends: backends(),
      };
      return await formatQueueUsage(options, loginOf);
    } catch {
      return "I could not build the backend usage right now. Send /usage again in a moment.";
    }
  };
}
