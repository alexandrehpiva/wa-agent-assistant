/**
 * `wa doctor` lists the accounts of the assistant queue, one line per account: ok, blocked until HH:MM (usage
 * limit, saying whether another account answers meanwhile) or not logged in. Three queues can differ and each
 * has its own state: the RUNNING one (the assistant the daemon started; only it serves until a restart), the
 * APPROVED one (approved snapshot; without it, the default, like the daemon at startup), which only takes
 * effect after a restart, and the PROPOSED one (`config.json`), which says whether it needs the authenticator
 * code. The per-account lines come from the running queue; with the assistant stopped, from the approved one
 * it will start with. Reads `agent_backend_state` READ-ONLY and checks each account's login with `claude auth
 * status` run with its folder; a missing or locked database becomes a warning, never an error. The account
 * folder only appears in the login command (shell literal), never in the lines.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type BackendLoginProbe, probeBackendLogin } from "../agent/backend-login-probe.js";
import { formatLocal } from "../agent/daemon-state.js";
import { diffConfigs } from "../agent/human-gate/config-diff.js";
import { needsAuthenticatorCode } from "../agent/human-gate/index.js";
import { describeBackend } from "../agent/providers/provider-description.js";
import { type BackendStateRecord, backendStateFromRow } from "../agent/store/agent-store.js";
import type { ExecText } from "../agent/usage-probe.js";
import type { DoctorCheck } from "../cli/doctor.js";
import { shellQuote } from "../cli/mcp-config.js";
import { DbPurpose } from "../core/db-key.js";
import { processEnv } from "../core/env.js";
import { GATEWAY_DEFAULT_CAPABILITIES } from "../core/model-provider.js";
import type { SqlDatabase } from "../core/sql.js";
import { t } from "../i18n/index.js";
import {
  accountOf,
  type BackendSpec,
  defaultAssistantConfig,
  isClaudeCliBackend,
  isGatewayBackend,
  isLastResortBackend,
  parseAssistantConfig,
} from "../policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../policy/config-schema.js";
import type { NineRouterKeyStore } from "../secrets/ninerouter-keychain.js";
import { createNineRouterKeyStore, secretBackendOptions } from "../secrets/secret-backends.js";
import { openDatabase } from "../store/db-driver.js";
import { approvedConfigPath, loadApprovedConfig } from "./approved-config.js";

export type { BackendLoginProbe } from "../agent/backend-login-probe.js";

/** `config.json` queue that differs from the approved one: `needsCode` = adds an account or changes a folder (TOTP gate). */
export interface PendingBackends {
  needsCode: boolean;
}

/**
 * Queue of the assistant the daemon started: `not_running` = daemon or assistant stopped; `unknown` = the daemon
 * runs but did not say which queue serves.
 */
export type RunningBackends =
  | { state: "running"; backends: readonly BackendSpec[] }
  | { state: "not_running" }
  | { state: "unknown" };

export interface BackendDoctorInput {
  /** Queue for the per-account lines: the running one or, with the assistant stopped, the approved one. */
  backends: readonly BackendSpec[];
  running: RunningBackends["state"];
  /** Approved queue differs from the running one: only takes effect after the daemon restarts. */
  approvedWaitsRestart: boolean;
  pending: PendingBackends | null;
  states: readonly BackendStateRecord[];
  login: ReadonlyMap<string, BackendLoginProbe>;
  now: number;
}

function loginCommand(spec: BackendSpec): string {
  if (isClaudeCliBackend(spec) && spec.configDir !== null)
    return `CLAUDE_CONFIG_DIR=${shellQuote(spec.configDir)} claude auth login`;
  return describeBackend(spec).loginHint;
}

/** What the gateway provider does differently from an Anthropic account, in one phrase for the doctor. */
function gatewayWords(spec: BackendSpec): string {
  if (!isGatewayBackend(spec)) return "";
  const capabilities = describeBackend(spec).capabilities ?? GATEWAY_DEFAULT_CAPABILITIES;
  const words = [
    t("daemon.backendDoctor.gateway.model", { model: spec.model }),
    capabilities.systemPrompt === "native"
      ? t("daemon.backendDoctor.gateway.nativePersona")
      : t("daemon.backendDoctor.gateway.personaFolded"),
    capabilities.parallelToolCalls
      ? t("daemon.backendDoctor.gateway.parallelTools")
      : t("daemon.backendDoctor.gateway.oneTool"),
    capabilities.images
      ? t("daemon.backendDoctor.gateway.seesImages")
      : t("daemon.backendDoctor.gateway.noImages"),
    capabilities.anthropicServerTools
      ? t("daemon.backendDoctor.gateway.servesGroups")
      : t("daemon.backendDoctor.gateway.noGroups"),
    capabilities.usageProbe === "none"
      ? t("daemon.backendDoctor.gateway.noQuotaProbe")
      : t("daemon.backendDoctor.gateway.quotaProbe"),
  ];
  return t("daemon.backendDoctor.gateway.list", { words: words.join(", ") });
}

/** A queue without an Anthropic account is accepted, but dev sessions are left without an account. */
function homeCheck(backends: readonly BackendSpec[]): DoctorCheck[] {
  if (backends.some((spec) => isClaudeCliBackend(spec) && spec.configDir === null)) return [];
  return [
    {
      name: t("daemon.backendDoctor.home.name"),
      status: "warn",
      detail: t("daemon.backendDoctor.home.detail"),
      fix: t("daemon.backendDoctor.home.fix"),
    },
  ];
}

function servesWords(spec: BackendSpec): string {
  const serves = [
    ...spec.classes,
    ...(isClaudeCliBackend(spec) && spec.configDir === null ? [t("daemon.backendDoctor.devSessions")] : []),
  ];
  return serves.length > 0
    ? t("daemon.backendDoctor.serves", { classes: serves.join(", ") })
    : t("daemon.backendDoctor.servesNothing");
}

function stateChecks(input: BackendDoctorInput): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  if (input.running === "not_running") {
    checks.push({
      name: t("daemon.backendDoctor.running.name"),
      status: "ok",
      detail: t("daemon.backendDoctor.running.notRunning"),
    });
  } else if (input.running === "unknown") {
    checks.push({
      name: t("daemon.backendDoctor.running.name"),
      status: "warn",
      detail: t("daemon.backendDoctor.running.unknown"),
    });
  }
  if (input.approvedWaitsRestart) {
    checks.push({
      name: t("daemon.backendDoctor.waitsRestart.name"),
      status: "warn",
      detail: t("daemon.backendDoctor.waitsRestart.detail"),
      fix: t("daemon.backendDoctor.waitsRestart.fix"),
    });
  }
  if (input.pending) {
    checks.push({
      name: t("daemon.backendDoctor.proposed.name"),
      status: "warn",
      detail: input.pending.needsCode
        ? t("daemon.backendDoctor.proposed.needsCode")
        : t("daemon.backendDoctor.proposed.noCode"),
    });
  }
  return checks;
}

export function backendDoctorChecks(input: BackendDoctorInput): DoctorCheck[] {
  const states = new Map(input.states.map((state) => [state.account, state]));
  const blockOf = (spec: BackendSpec) => {
    const state = states.get(accountOf(spec));
    return state?.blockedUntil !== null && state?.blockedUntil !== undefined && state.blockedUntil > input.now
      ? state
      : null;
  };
  const needsLogin = (spec: BackendSpec): boolean => {
    const probe = input.login.get(spec.id) ?? null;
    return probe?.loggedIn === false || (probe === null && blockOf(spec)?.blockReason === "needs_login");
  };
  /** Accounts free right now that serve some class of `spec` (the router would try them in its place). */
  const freeFor = (spec: BackendSpec): BackendSpec[] =>
    input.backends.filter(
      (other) =>
        other !== spec &&
        !isLastResortBackend(other) &&
        other.classes.some((taskClass) => spec.classes.includes(taskClass)) &&
        blockOf(other) === null &&
        !needsLogin(other),
    );
  const lines = input.backends.map((spec): DoctorCheck => {
    const name = t("daemon.backendDoctor.line.name", { id: spec.id });
    if (needsLogin(spec)) {
      return {
        name,
        status: "warn",
        detail: t("daemon.backendDoctor.line.needsLogin"),
        fix: t("daemon.backendDoctor.line.loginFix", { command: loginCommand(spec) }),
      };
    }
    const block = blockOf(spec);
    if (
      (block?.blockReason === "usage_limit" || block?.blockReason === "usage_limit_no_reset") &&
      block.blockedUntil !== null
    ) {
      const free = freeFor(spec).map((other) => other.id);
      const meanwhile =
        free.length === 0
          ? t("daemon.backendDoctor.line.noOtherAccount")
          : t(
              free.length === 1
                ? "daemon.backendDoctor.line.answersMeanwhileOne"
                : "daemon.backendDoctor.line.answersMeanwhileMany",
              { accounts: free.join(", ") },
            );
      const dev =
        isClaudeCliBackend(spec) && spec.configDir === null
          ? t("daemon.backendDoctor.line.devWaitUntil")
          : "";
      const at = formatLocal(block.blockedUntil, input.now);
      const what =
        block.blockReason === "usage_limit"
          ? t("daemon.backendDoctor.line.blockedUntil", { at })
          : t("daemon.backendDoctor.line.limitNoReset", { at });
      return { name, status: "warn", detail: `${what}; ${meanwhile}${dev}` };
    }
    const checked =
      (input.login.get(spec.id) ?? null) === null ? t("daemon.backendDoctor.line.loginNotChecked") : "";
    return {
      name,
      status: "ok",
      detail: t("daemon.backendDoctor.line.ok", {
        details: `${servesWords(spec)}${checked}${gatewayWords(spec)}`,
      }),
    };
  });
  return [
    ...lines,
    ...lastResortChecks(input, blockOf, needsLogin),
    ...homeCheck(input.backends),
    ...stateChecks(input),
  ];
}

/**
 * One line per last-resort entry: is it armed (key present), would it answer right now (every other entry out for at
 * least its wait) and what it does not serve. Reports only; nothing here starts a run or reads the key.
 */
function lastResortChecks(
  input: BackendDoctorInput,
  blockOf: (spec: BackendSpec) => BackendStateRecord | null,
  needsLogin: (spec: BackendSpec) => boolean,
): DoctorCheck[] {
  return input.backends.filter(isLastResortBackend).map((spec): DoctorCheck => {
    const name = t("daemon.backendDoctor.lastResort.name", { id: spec.id });
    if (needsLogin(spec)) {
      return {
        name,
        status: "warn",
        detail: t("daemon.backendDoctor.lastResort.notArmed"),
        fix: t("daemon.backendDoctor.lastResort.fix", { command: describeBackend(spec).loginHint }),
      };
    }
    const waitMs = spec.lastResortWaitMinutes * 60_000;
    const others = input.backends.filter(
      (other) => !isLastResortBackend(other) && other.classes.some((c) => spec.classes.includes(c)),
    );
    const out = others.filter((other) => {
      if (needsLogin(other)) return true;
      const block = blockOf(other);
      const usage = block?.blockReason === "usage_limit" || block?.blockReason === "usage_limit_no_reset";
      return usage && block?.blockedUntil !== null && block?.blockedUntil !== undefined
        ? block.blockReason === "usage_limit_no_reset" || block.blockedUntil - input.now >= waitMs
        : false;
    });
    const answersNow = others.length > 0 && out.length === others.length;
    const capabilities = describeBackend(spec).capabilities ?? GATEWAY_DEFAULT_CAPABILITIES;
    const lacks = [
      ...(capabilities.images ? [] : [t("daemon.backendDoctor.lastResort.lacksImages")]),
      ...(capabilities.anthropicServerTools ? [] : [t("daemon.backendDoctor.lastResort.lacksGroups")]),
      t("daemon.backendDoctor.devSessions"),
    ].join(", ");
    return {
      name,
      status: "ok",
      detail: t("daemon.backendDoctor.lastResort.armed", {
        model: spec.model,
        minutes: spec.lastResortWaitMinutes,
        out: out.length,
        total: others.length,
        state: answersNow
          ? t("daemon.backendDoctor.lastResort.wouldAnswer")
          : t("daemon.backendDoctor.lastResort.stayIdle"),
        lacks,
      }),
    };
  });
}

const defaultExec: ExecText = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });

function readStates(stateDir: string): BackendStateRecord[] {
  const path = join(stateDir, "agent.sqlite");
  if (!existsSync(path)) return [];
  let db: SqlDatabase | null = null;
  try {
    db = openDatabase(path, { purpose: DbPurpose.Agent, readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_backend_state'")
      .get();
    if (table === undefined) return [];
    return (
      db.prepare("SELECT * FROM agent_backend_state").all() as Parameters<typeof backendStateFromRow>[0][]
    ).map(backendStateFromRow);
  } finally {
    db?.close();
  }
}

/** Approved queue: the snapshot's; without it (or corrupt), the default, like the daemon at startup. */
async function approvedBackends(stateDir: string): Promise<BackendSpec[]> {
  const approved = await loadApprovedConfig(approvedConfigPath(stateDir), stateDir);
  return approved.status === "ok" ? approved.config.assistant.backends : defaultAssistantConfig().backends;
}

const sameQueue = (a: readonly BackendSpec[], b: readonly BackendSpec[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

function pendingOf(
  stateDir: string,
  approved: readonly BackendSpec[],
  configured: readonly BackendSpec[],
): PendingBackends | null {
  if (sameQueue(approved, configured)) return null;
  const policy = defaultPolicyConfig(stateDir);
  const diff = diffConfigs(
    { policy, assistant: parseAssistantConfig({ backends: approved }) },
    { policy, assistant: parseAssistantConfig({ backends: configured }) },
  );
  return { needsCode: needsAuthenticatorCode(diff.looser) };
}

/** Asks the daemon which queue the assistant runs (`agentBackends` route, owner only). */
export async function queryRunningBackends(input: {
  daemonRunning: () => Promise<boolean>;
  callModule: <T>(method: string, body: unknown) => Promise<T>;
}): Promise<RunningBackends> {
  if (!(await input.daemonRunning().catch(() => false))) return { state: "not_running" };
  try {
    const reply = await input.callModule<{ running: BackendSpec[] | null }>("agentBackends", {});
    return reply.running === null ? { state: "not_running" } : { state: "running", backends: reply.running };
  } catch {
    return { state: "unknown" };
  }
}

export async function runBackendDoctor(input: {
  stateDir: string;
  /** Proposed queue, from `config.json` (the approved one comes from the snapshot). */
  configured: readonly BackendSpec[];
  running: RunningBackends;
  /** Path of `claude`; `null` = login not checked. */
  command: string | null;
  /** Path of `agent`; `null` = `agent-cli` login not checked. */
  agentCommand?: string | null;
  home: string;
  parentEnv?: NodeJS.ProcessEnv;
  exec?: ExecText;
  nineRouterKeychain?: NineRouterKeyStore;
  now?: number;
}): Promise<DoctorCheck[]> {
  const approved = await approvedBackends(input.stateDir);
  const backends = input.running.state === "running" ? input.running.backends : approved;
  const approvedWaitsRestart = input.running.state === "running" && !sameQueue(approved, backends);
  const pending = pendingOf(input.stateDir, approved, input.configured);
  let states: BackendStateRecord[];
  try {
    states = readStates(input.stateDir);
  } catch (error) {
    return [
      {
        name: t("daemon.backendDoctor.tableName"),
        status: "warn",
        detail: t("daemon.backendDoctor.couldNotRead", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      },
    ];
  }
  const probeInput = {
    command: input.command,
    agentCommand: input.agentCommand ?? null,
    home: input.home,
    parentEnv: input.parentEnv ?? processEnv(),
    exec: input.exec ?? defaultExec,
    nineRouterKeychain:
      input.nineRouterKeychain ?? createNineRouterKeyStore(secretBackendOptions(input.stateDir)),
  };
  const login = new Map<string, BackendLoginProbe>();
  for (const spec of backends) {
    login.set(spec.id, await probeBackendLogin(spec, probeInput));
  }
  return backendDoctorChecks({
    backends,
    running: input.running.state,
    approvedWaitsRestart,
    pending,
    states,
    login,
    now: input.now ?? Date.now(),
  });
}
