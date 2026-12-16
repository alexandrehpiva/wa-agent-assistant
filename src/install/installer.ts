/**
 * Orchestration of `wa install` / `wa uninstall` / `wa install status`. Idempotent: a second run with the
 * same content calls neither `bootout` nor `claude mcp add`. It only talks to the world through the ports
 * (`InstallEnv`).
 */
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { type BackendSpec, parseAssistantConfig } from "../policy/index.js";
import { bootstrapConfig } from "./bootstrap.js";
import { checkClaudeVersion, DEFAULT_MIN_CLAUDE_VERSION, nodeMajor } from "./doctor-checks.js";
import { desiredMcpRegistration, registerMcp, sameRegistration, unregisterMcp } from "./mcp-register.js";
import { desiredPlist, plistHash, plistPathFor } from "./plist.js";
import {
  DEFAULT_LABEL,
  type InstallEnv,
  MCP_SERVER_NAME,
  ServiceManager,
  type ServiceManagerKind,
} from "./ports.js";
import {
  assertSystemdAvailable,
  installSystemdUnit,
  planSystemdSteps,
  systemdServiceStatus,
  uninstallSystemdUnit,
  usesSystemd,
} from "./systemd-service.js";

/**
 * How Claude Code is billed, which decides the default of the daily dollar limit in a NEW configuration:
 * - `subscription`: a flat monthly fee; the dollar figure per reply is only an estimate, so the limit is left off;
 * - `api-key`: pay per use; the dollar figure is real money, so the limit is 5;
 * - `unknown`: not determined with certainty; the installer asks (interactive) or writes nothing (not interactive), so
 *   the schema's own default of 5 stays.
 */
export type LoginKind = "subscription" | "api-key" | "unknown";

/** `authMethod` that `claude auth status` reports for a subscription login (the only method that is mapped). */
export const SUBSCRIPTION_AUTH_METHOD = "claude.ai";

/** Daily dollar limit to write for a login kind: `null` (off) for a subscription, 5 for an API key, nothing when unknown. */
export function dailyBudgetFor(kind: LoginKind): number | null | undefined {
  if (kind === "subscription") return null;
  return kind === "api-key" ? 5 : undefined;
}

/**
 * The login kind, from `claude auth status` (no secret is read: the output carries the method, not a credential).
 * Only a logged-in `claude.ai` method is certain to be a subscription; every other output, a missing `claude` or a
 * failed call is `unknown`, so the daily limit never turns off by a guess.
 */
export async function detectLoginKind(env: InstallEnv): Promise<LoginKind> {
  if (!env.claude) return "unknown";
  const auth = await env.claude.authStatus().catch(() => null);
  return auth?.loggedIn && auth.authMethod === SUBSCRIPTION_AUTH_METHOD ? "subscription" : "unknown";
}

/** The account queue a NEW configuration starts with (the schema default: the one account in `~/.claude`). */
export function defaultQueue(): readonly BackendSpec[] {
  return parseAssistantConfig({}).backends;
}

/**
 * The billing of a whole account queue, which is what the daily dollar limit covers. It is `subscription` only when
 * EVERY entry is a Claude account logged in with a subscription; one entry that is paid per use (a gateway or an HTTP
 * API) makes it `api-key`, and an entry whose billing cannot be told (another agent, a Claude account in another
 * folder) leaves it `unknown`. In doubt the limit stays on.
 */
export async function queueLoginKind(env: InstallEnv, queue: readonly BackendSpec[]): Promise<LoginKind> {
  if (queue.some((entry) => entry.kind === "ninerouter" || entry.kind === "openai-http")) return "api-key";
  let home: LoginKind | null = null;
  for (const entry of queue) {
    if (entry.kind !== "claude-cli" || entry.configDir !== null) return "unknown";
    home ??= await detectLoginKind(env);
  }
  return home ?? "unknown";
}

/**
 * The daily dollar limit to write into a NEW configuration whose account queue is `queue`: `null` (off) only when the
 * whole queue is paid by subscription, 5 when any entry is paid per use, nothing when it cannot be told. `decided` is
 * what the owner answered when the queue's billing was `unknown`; it never overrides a queue that is paid per use.
 */
export async function dailyBudgetForQueue(
  env: InstallEnv,
  queue: readonly BackendSpec[],
  decided?: LoginKind,
): Promise<number | null | undefined> {
  const queueKind = await queueLoginKind(env, queue);
  return dailyBudgetFor(queueKind === "api-key" ? queueKind : (decided ?? queueKind));
}

export interface InstallOptions {
  /**
   * Decided login kind (the CLI asks when the queue's billing could not be told); absent = detected here, `unknown`
   * keeps 5. A queue with an entry paid per use is `api-key` whatever this says.
   */
  loginKind?: LoginKind;
  withAssistant: boolean;
  /** `false` = `--no-mcp`. */
  registerMcp: boolean;
  label: string;
  minClaudeVersion: string;
  /** `--language`: written to the new `config.json`; absent = the file is left as it is. */
  language?: Locale;
}

export function defaultInstallOptions(overrides: Partial<InstallOptions> = {}): InstallOptions {
  return {
    withAssistant: false,
    registerMcp: true,
    label: DEFAULT_LABEL,
    minClaudeVersion: DEFAULT_MIN_CLAUDE_VERSION,
    ...overrides,
  };
}

export interface PlanStep {
  description: string;
  /** Command that would be run, for display (never run in dry-run). */
  command?: string;
}

/** Plan shown by `--dry-run`: it calls no side-effect port. */
export function planInstall(env: InstallEnv, options: InstallOptions): PlanStep[] {
  const steps: PlanStep[] = [
    { description: t("installOps.installer.prerequisites") },
    {
      description: t("installOps.installer.createStateAndConfig", {
        stateDir: env.stateDir,
        configPath: env.configPath,
        state: t(
          options.withAssistant ? "installOps.installer.stateEnabled" : "installOps.installer.stateDisabled",
        ),
      }),
    },
  ];
  steps.push(...(usesSystemd(env) ? planSystemdSteps(env, options.label) : planLaunchdSteps(env, options)));
  if (options.registerMcp) {
    const mcp = desiredMcpRegistration(env.nodePath, env.mcpEntry, env.customHome);
    const envFlags = Object.entries(mcp.env)
      .map(([k, v]) => ` --env ${k}=${v}`)
      .join("");
    steps.push({
      description: t("installOps.installer.registerMcpPlan"),
      command: `claude mcp add --scope user ${MCP_SERVER_NAME}${envFlags} -- ${[mcp.command, ...mcp.args].join(" ")}`,
    });
  }
  return steps;
}

function planLaunchdSteps(env: InstallEnv, options: InstallOptions): PlanStep[] {
  const plist = desiredPlist(env, options.label);
  const domain = `gui/${env.uid}`;
  return [
    {
      description: t("installOps.installer.writePlist", { path: plist.path, hash: plist.hash.slice(0, 12) }),
    },
    {
      description: t("installOps.installer.unloadIfChanged"),
      command: `launchctl bootout ${domain}/${options.label}`,
    },
    {
      description: t("installOps.installer.loadService"),
      command: `launchctl bootstrap ${domain} ${plist.path}`,
    },
    {
      description: t("installOps.installer.startNow"),
      command: `launchctl kickstart ${domain}/${options.label}`,
    },
  ];
}

export interface InstallReport {
  actions: string[];
  warnings: string[];
  plistPath: string;
  plistChanged: boolean;
  mcp: "added" | "replaced" | "unchanged" | "skipped";
  /** Absent = launchd. With `systemd`, `plistPath` and `plistChanged` describe the user unit file. */
  serviceManager?: ServiceManagerKind;
}

export async function runInstall(env: InstallEnv, options: InstallOptions): Promise<InstallReport> {
  const actions: string[] = [];
  const warnings: string[] = [];

  // 1. prerequisites (nothing is written before they pass)
  if (nodeMajor(env.nodeVersion) < 24) {
    throw new WaError("INVALID_INPUT", `Node ${env.nodeVersion} is too old: Node 24 or newer is required.`);
  }
  if (!(await env.entriesExist())) {
    throw new WaError(
      "INVALID_INPUT",
      `Build output not found at ${env.cliEntry}. Run \`pnpm build\` first.`,
    );
  }
  if (usesSystemd(env)) await assertSystemdAvailable(env);
  let mcpEnabled = options.registerMcp;
  if (!env.claude) {
    if (options.withAssistant) {
      throw new WaError(
        "INVALID_INPUT",
        "`claude` was not found on this machine; --with-assistant needs it.",
      );
    }
    if (mcpEnabled) warnings.push(t("installOps.installer.claudeNotFoundSkipMcp"));
    mcpEnabled = false;
  } else {
    const version = await checkClaudeVersion(env.claude, options.minClaudeVersion);
    if (!version.ok) {
      if (options.withAssistant) throw new WaError("INVALID_INPUT", `claude: ${version.detail}`);
      warnings.push(t("installOps.installer.claudeDetail", { detail: version.detail }));
    }
    const auth = await env.claude.authStatus();
    if (!auth.loggedIn) {
      warnings.push(t("installOps.installer.claudeNotLoggedIn"));
    }
  }

  // 2. state and configuration
  const dailyBudgetUsd = await dailyBudgetForQueue(env, defaultQueue(), options.loginKind);
  const boot = await bootstrapConfig(env, {
    withAssistant: options.withAssistant,
    ...(dailyBudgetUsd === undefined ? {} : { dailyBudgetUsd }),
    ...(options.language ? { language: options.language } : {}),
  });
  actions.push(...boot.actions);

  // 3. service: systemd user unit (Linux and WSL2) or plist + launchd (macOS)
  const service = usesSystemd(env)
    ? await installSystemdUnit(env, options.label, actions)
    : await installLaunchdService(env, options.label, actions);

  // 4. MCP
  let mcp: InstallReport["mcp"] = "skipped";
  if (mcpEnabled && env.claude) {
    mcp = await registerMcp(env.claude, desiredMcpRegistration(env.nodePath, env.mcpEntry, env.customHome));
    actions.push(
      mcp === "unchanged"
        ? t("installOps.installer.mcpAlreadyRegistered")
        : t(mcp === "added" ? "installOps.installer.mcpAdded" : "installOps.installer.mcpReplaced"),
    );
  }
  return {
    actions,
    warnings,
    plistPath: service.path,
    plistChanged: service.changed,
    mcp,
    ...(usesSystemd(env) ? { serviceManager: ServiceManager.Systemd } : {}),
  };
}

/** plist + launchd (the macOS steps of `runInstall`). */
async function installLaunchdService(
  env: InstallEnv,
  label: string,
  actions: string[],
): Promise<{ path: string; changed: boolean }> {
  const domain = `gui/${env.uid}`;
  const plist = desiredPlist(env, label);
  const existing = await env.fs.readText(plist.path);
  const identical = existing !== null && plistHash(existing) === plist.hash;
  const state = await env.launchctl.print(domain, label);
  if (!identical) {
    await env.fs.mkdir(env.launchAgentsDir, 0o755).catch(() => undefined);
    await env.fs.writeText(plist.path, plist.content, 0o644);
    actions.push(t("installOps.installer.wrotePlist", { path: plist.path }));
    if (state.loaded) {
      await env.launchctl.bootout(domain, label);
      actions.push(t("installOps.installer.bootoutPlistChanged"));
    }
    await env.launchctl.bootstrap(domain, plist.path);
    await env.launchctl.kickstart(domain, label, true);
    actions.push("launchctl bootstrap + kickstart");
  } else if (!state.loaded) {
    await env.launchctl.bootstrap(domain, plist.path);
    await env.launchctl.kickstart(domain, label, false);
    actions.push(t("installOps.installer.bootstrapNotLoaded"));
  } else {
    actions.push(t("installOps.installer.alreadyUpToDate"));
  }
  return { path: plist.path, changed: !identical };
}

export interface UninstallReport {
  actions: string[];
}

export async function runUninstall(
  env: InstallEnv,
  options: { label: string; purgeConfig: boolean; registerMcp: boolean },
): Promise<UninstallReport> {
  const actions: string[] = [];
  if (usesSystemd(env)) {
    await uninstallSystemdUnit(env, options.label, actions);
  } else {
    const domain = `gui/${env.uid}`;
    const state = await env.launchctl.print(domain, options.label);
    if (state.loaded) {
      await env.launchctl.bootout(domain, options.label);
      actions.push("launchctl bootout");
    }
    const path = plistPathFor(env.launchAgentsDir, options.label);
    if ((await env.fs.readText(path)) !== null) {
      await env.fs.remove(path);
      actions.push(t("installOps.installer.removedPath", { path }));
    }
  }
  if (options.registerMcp && env.claude) {
    if ((await unregisterMcp(env.claude)) === "removed") actions.push(t("installOps.installer.mcpRemoved"));
  }
  if (options.purgeConfig && (await env.fs.readText(env.configPath)) !== null) {
    await env.fs.remove(env.configPath);
    actions.push(t("installOps.installer.removedPath", { path: env.configPath }));
  }
  if (actions.length === 0) actions.push(t("installOps.installer.nothingToUninstall"));
  return { actions };
}

export interface InstallStatus {
  label: string;
  plistPath: string;
  plistPresent: boolean;
  plistUpToDate: boolean;
  launchd: { loaded: boolean; state?: string; pid?: number };
  daemonHealthy: boolean;
  /** Absent = launchd. With `systemd`, the plist fields and `launchd` describe the user unit. */
  serviceManager?: ServiceManagerKind;
  mcp: { registered: boolean; upToDate: boolean } | "unknown";
  assistantEnabled: boolean | "unknown";
}

export async function installStatus(env: InstallEnv, label: string): Promise<InstallStatus> {
  const systemd = usesSystemd(env) ? await systemdServiceStatus(env, label) : null;
  const domain = `gui/${env.uid}`;
  const plist = systemd ? null : desiredPlist(env, label);
  const existing = plist ? await env.fs.readText(plist.path) : null;
  const launchd = systemd ? systemd.service : await env.launchctl.print(domain, label);
  let mcp: InstallStatus["mcp"] = "unknown";
  if (env.claude) {
    const current = await env.claude.mcpGet(MCP_SERVER_NAME);
    mcp = {
      registered: current !== null,
      upToDate:
        current !== null &&
        sameRegistration(current, desiredMcpRegistration(env.nodePath, env.mcpEntry, env.customHome)),
    };
  }
  let assistantEnabled: InstallStatus["assistantEnabled"] = "unknown";
  const config = await env.fs.readText(env.configPath);
  if (config !== null) {
    try {
      const parsed = JSON.parse(config) as { assistant?: { enabled?: unknown } };
      assistantEnabled = parsed.assistant?.enabled === true;
    } catch {
      assistantEnabled = "unknown";
    }
  } else assistantEnabled = false;
  return {
    label,
    plistPath: systemd ? systemd.path : (plist?.path ?? ""),
    plistPresent: systemd ? systemd.present : existing !== null,
    plistUpToDate: systemd
      ? systemd.upToDate
      : existing !== null && plist !== null && plistHash(existing) === plist.hash,
    launchd,
    ...(systemd ? { serviceManager: ServiceManager.Systemd } : {}),
    daemonHealthy: await env.daemonRunning(),
    mcp,
    assistantEnabled,
  };
}
