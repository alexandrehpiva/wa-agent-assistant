/**
 * `/usage` covers every backend of the approved queue. `claude-cli` accounts use `claude -p /usage` per config
 * folder; `agent-cli`, `openai-http` and the gateway providers of the single harness (`ninerouter`) have no safe
 * quota probe, so they only report the doctor state, the capabilities and the assistant's local spend, without
 * inventing a provider limit.
 */
import { join } from "node:path";
import type { Clock } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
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
import { type AccountAdvisor, type AdvisedAccount, advisedAccountOf } from "./backends/account-advisor.js";
import { formatLocal } from "./daemon-state.js";
import { capabilityWords, describeBackend } from "./providers/provider-description.js";
import { buildChildEnv, withAccountConfigDir } from "./runner/launch-profile.js";
import type { BackendStateRecord } from "./store/agent-store.js";
import { createUsageProbe, type ExecText, formatUsage, parseUsage, type UsageLine } from "./usage-probe.js";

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
  /**
   * The account manager (`cca status --json`). The default slot (`~/.claude`) is read from it when it measured the
   * account recently (the `claude -p /usage` of that folder scans every session and takes 15 s or more), and any
   * account falls back to it when its own `/usage` does not answer.
   */
  advisor?: AccountAdvisor;
}

/** A manager measurement is fresh enough to replace the slow probe of the default slot. */
const MANAGER_USAGE_FRESH_MS = 10 * 60 * 1000;
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Dec 10 at 1:30am` in the daemon's local time, the shape `formatResetTime` already understands. */
function resetText(epochMs: number | null | undefined): string | null {
  if (epochMs === null || epochMs === undefined) return null;
  const d = new Date(epochMs);
  const hour24 = d.getHours();
  const hour = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minutes = d.getMinutes() === 0 ? "" : `:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${EN_MONTHS[d.getMonth()]} ${d.getDate()} at ${hour}${minutes}${hour24 < 12 ? "am" : "pm"}`;
}

/** The usage lines the account manager measured, or `null` when it has no number to trust. */
function managerUsage(account: AdvisedAccount | null): { lines: UsageLine[]; measuredAt: number } | null {
  if (account === null || !account.measured || account.measuredAt === null) return null;
  const lines: UsageLine[] = [];
  if (account.fiveHourPercent !== null && account.fiveHourPercent !== undefined) {
    lines.push({
      kind: "session",
      label: "",
      usedPct: Math.min(100, account.fiveHourPercent),
      resets: resetText(account.fiveHourResetsAt),
    });
  }
  if (account.weeklyPercent !== null && account.weeklyPercent !== undefined) {
    lines.push({
      kind: "week",
      label: "",
      usedPct: Math.min(100, account.weeklyPercent),
      resets: resetText(account.weeklyResetsAt),
    });
  }
  return lines.length === 0 ? null : { lines, measuredAt: account.measuredAt };
}

function stateFor(spec: BackendSpec, states: readonly BackendStateRecord[]): BackendStateRecord | null {
  return states.find((row) => row.account === accountOf(spec)) ?? null;
}

function blockLine(spec: BackendSpec, state: BackendStateRecord, now: number): string | null {
  if (state.blockedUntil === null || state.blockedUntil <= now) return null;
  const at = formatLocal(state.blockedUntil, now);
  if (state.blockReason === "needs_login") {
    return isClaudeCliBackend(spec)
      ? t("agentRuntime.usageQueue.blockedNoLoginAccount", { at })
      : t("agentRuntime.usageQueue.blockedNoLoginProvider", {
          at,
          provider: describeBackend(spec).displayName,
        });
  }
  if (state.blockReason === "usage_limit_no_reset") {
    return t("agentRuntime.usageQueue.blockedNoReset", { at });
  }
  return t("agentRuntime.usageQueue.blockedPlanLimit", { at });
}

function loginLine(spec: BackendSpec, probe: BackendLoginProbe | null): string {
  if (probe === null) return t("agentRuntime.usageQueue.loginNotChecked");
  if (probe.loggedIn) return t("agentRuntime.usageQueue.loginOk");
  if (isOpenAiHttpBackend(spec) || isNineRouterBackend(spec))
    return t("agentRuntime.usageQueue.loginNineRouterKey");
  if (isAgentCliBackend(spec)) return t("agentRuntime.usageQueue.loginAgent");
  if (!isClaudeCliBackend(spec))
    return t("agentRuntime.usageQueue.loginWords", { words: describeBackend(spec).loginWords });
  return t("agentRuntime.usageQueue.loginClaude");
}

function kindTitle(spec: BackendSpec): string {
  return describeBackend(spec).displayName;
}

/** First line of a backend section: the id in bold and its kind. */
function headerLine(spec: BackendSpec): string {
  return t("agentRuntime.usageQueue.header", { id: spec.id, kind: kindTitle(spec) });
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
  const lines = [headerLine(spec)];
  if (isGatewayBackend(spec)) {
    lines.push(t("agentRuntime.usageQueue.model", { model: spec.model }));
    if (description.capabilities) {
      lines.push(
        t("agentRuntime.usageQueue.capabilities", { words: capabilityWords(description.capabilities) }),
      );
    }
  }
  lines.push(loginLine(spec, login));
  const block = state ? blockLine(spec, state, now) : null;
  if (block) lines.push(t("agentRuntime.usageQueue.state", { state: block }));
  else if (login?.loggedIn) lines.push(t("agentRuntime.usageQueue.stateAvailable"));
  else lines.push(t("agentRuntime.usageQueue.stateSkipped"));
  lines.push(t("agentRuntime.usageQueue.providerQuota"));
  if (state?.lastFailure)
    lines.push(t("agentRuntime.usageQueue.lastFailure", { failure: state.lastFailure }));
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
      if (command === null) return t("agentRuntime.usageQueue.binaryMissing");
      const advised = options.advisor
        ? await options.advisor.refresh().then(
            () => {
              const advice = options.advisor?.read() ?? null;
              return advice === null ? null : advisedAccountOf(advice, spec.configDir);
            },
            () => null,
          )
        : null;
      const measured = managerUsage(advised);
      const fromManager = (): string | null => {
        if (measured === null) return null;
        const age = Math.max(0, Math.round((now - measured.measuredAt) / 60_000));
        return [
          formatUsage(measured.lines, { accountLabel: spec.id }),
          t("agentRuntime.usageProbe.fromManager", { minutes: age }),
        ].join("\n");
      };
      if (
        spec.configDir === null &&
        measured !== null &&
        now - measured.measuredAt <= MANAGER_USAGE_FRESH_MS
      ) {
        const text = fromManager();
        if (text !== null) return text;
      }
      const probe = createUsageProbe({
        command,
        cwd: join(options.stateDir, "usage-probe", spec.id),
        env: claudeProbeEnv(options, spec),
        accountLabel: spec.id,
        ...(options.exec ? { exec: options.exec } : {}),
      });
      const answer = await probe();
      return answer === t("agentRuntime.usageProbe.noAnswer") ? (fromManager() ?? answer) : answer;
    });

  for (const spec of options.backends) {
    if (isClaudeCliBackend(spec)) {
      if (options.command === null) {
        sections.push(
          [
            headerLine(spec),
            loginLine(spec, await loginOf(spec)),
            t("agentRuntime.usageQueue.binaryMissing"),
          ].join("\n"),
        );
        continue;
      }
      const login = await loginOf(spec);
      const header = headerLine(spec);
      const loginHint = login !== null && !login.loggedIn ? loginLine(spec, login) : null;
      const usage = await readClaude(spec);
      const state = stateFor(spec, states);
      const stateNote = state ? blockLine(spec, state, now) : null;
      const body = [
        header,
        ...(loginHint ? [loginHint] : []),
        usage,
        ...(stateNote ? [t("agentRuntime.usageQueue.stateInDaemon", { state: stateNote })] : []),
      ].join("\n");
      sections.push(body);
    } else {
      sections.push(await nonClaudeSection(spec, stateFor(spec, states), await loginOf(spec), now));
    }
  }

  if (sections.length === 0) {
    return t("agentRuntime.usageQueue.noBackends");
  }

  const head = [t("agentRuntime.usageQueue.head")];
  const usage = options.assistantUsage?.();
  if (usage !== undefined) {
    head.push(
      t("agentRuntime.usageQueue.localSpend", { spent: usage.spentUsd.toFixed(2), runs: usage.runsLastHour }),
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
  /**
   * Finds `claude` when `command` is not configured, the same way the runner does (PATH and `~/.local/bin`). Without
   * it, a queue run by detection would report that the binary is not configured.
   */
  resolveCommand?: () => Promise<string | null>;
  agentCommand: string | null;
  home: string;
  parentEnv: NodeJS.ProcessEnv;
  stateDir: string;
  clock: Clock;
  backendStates: () => readonly BackendStateRecord[];
  assistantUsage?: () => { spentUsd: number; runsLastHour: number };
  nineRouterKeychain?: OpenAiKeyProbe;
  exec?: ExecText;
  advisor?: AccountAdvisor;
}): () => Promise<string> {
  const keychain: OpenAiKeyProbe = input.nineRouterKeychain ?? { exists: () => false };
  const loginOf =
    (command: string | null) =>
    async (spec: BackendSpec): Promise<BackendLoginProbe | null> =>
      probeBackendLogin(spec, {
        command,
        agentCommand: input.agentCommand,
        home: input.home,
        parentEnv: input.parentEnv,
        nineRouterKeychain: keychain,
        ...(input.exec ? { exec: input.exec } : {}),
      });
  return async () => {
    try {
      const { backends, resolveCommand: _resolve, ...rest } = input;
      const command = input.command ?? (await input.resolveCommand?.().catch(() => null)) ?? null;
      const options: QueueUsageProbeOptions = {
        ...rest,
        command,
        backends: backends(),
      };
      return await formatQueueUsage(options, loginOf(command));
    } catch {
      return t("agentRuntime.usageQueue.buildFailed");
    }
  };
}
