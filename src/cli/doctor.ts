/** `wa doctor`: environment checks. All I/O goes through `DoctorEnv`, so it is testable without a real disk. */
import type { ConnectionStatus } from "../core/types.js";
import { pickLocale, t } from "../i18n/index.js";
import { LOCALE_LABELS, SUPPORTED_LOCALES } from "../i18n/locales.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  /** How to fix it, when not ok. */
  fix?: string;
}

export interface PathInfo {
  exists: boolean;
  /** Permission bits (e.g. 0o700). */
  mode: number;
}

export interface DoctorEnv {
  nodeVersion: string;
  stateDir: string;
  /** Path of config.json. */
  configPath: string;
  statPath: (path: string) => Promise<PathInfo>;
  daemonRunning: () => Promise<boolean>;
  /** Connection status; only called with the daemon running. */
  connectionStatus: () => Promise<ConnectionStatus>;
  /** Raw language sources (`WA_AGENT_LANG` and `language` in config.json); absent = no language line. */
  language?: () => Promise<{ env?: string | undefined; config?: string | undefined }>;
  /** Assistant checks (`runInstallDoctorChecks`); only present when the real CLI wires them. */
  assistantChecks?: () => Promise<DoctorCheck[]>;
  /** Database encryption; runs with or without the daemon. */
  encryptionChecks?: () => Promise<DoctorCheck[]>;
  /** Is the daemon the launchd one and does it run the current build? Only called with the daemon running. */
  supervisionChecks?: () => Promise<DoctorCheck[]>;
  /** Group rule from config.json (read from disk; runs with or without the daemon). */
  groupPolicy?: () => Promise<{
    allowGroups: boolean;
    groupSendConfirmation: "always" | "off";
    /** How many groups skip the card (`policy.groupsWithoutConfirmation`). */
    groupsWithoutConfirmation?: number;
  }>;
  /** Group assistant model runs (read from the traces on disk; runs with or without the daemon). */
  groupRunChecks?: () => Promise<DoctorCheck[]>;
  /** Trace of the own-chat assistant (runs of the last 24 h); only with the daemon running. */
  runChecks?: () => Promise<DoctorCheck[]>;
}

/**
 * With `allowGroups` true and the card set to `always`, every group send waits for the account owner's yes on
 * WhatsApp, even for groups that were already in the allowlist of an older config (the semantics changed without a gate).
 */
export function groupSendCheck(policy: {
  allowGroups: boolean;
  groupSendConfirmation: "always" | "off";
  groupsWithoutConfirmation?: number;
}): DoctorCheck {
  if (!policy.allowGroups) {
    return { name: "Group sends", status: "ok", detail: "groups denied (policy.allowGroups is false)" };
  }
  if (policy.groupSendConfirmation === "always") {
    return {
      name: "Group sends",
      status: "warn",
      detail: `conditional release: a group must be in allowedRecipients (added one by one with the authenticator code); every send or change in it, from any actor (assistant, MCP sessions, CLI), waits for your answer to a WhatsApp card (1 yes, 2 no, or an adjustment), except the groups in policy.groupsWithoutConfirmation, which send with no card (${policy.groupsWithoutConfirmation ?? 0} now); cards expire in 15 minutes and groups are denied while the assistant is off; the group assistant answers only in its configured groups and sends through this same rule`,
      fix: "Nothing to fix if this is what you want. To go back to the old rule (allowlisted groups, no card), run `wa policy set groupSendConfirmation off` (human gate); to deny groups, `wa policy set allowGroups false`.",
    };
  }
  return {
    name: "Group sends",
    status: "warn",
    detail:
      "groups in allowedRecipients receive sends from any actor with no per-message confirmation (policy.groupSendConfirmation is off)",
    fix: "Run `wa policy set groupSendConfirmation always` to confirm each group send on WhatsApp.",
  };
}

const MIN_NODE_MAJOR = 24;

function octal(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

/** Which language is active and where it comes from; a value that is not supported was ignored (warn). */
export function languageCheck(sources: {
  env?: string | undefined;
  config?: string | undefined;
}): DoctorCheck {
  const picked = pickLocale(sources);
  const source = {
    env: t("lang.doctor.sourceEnv"),
    config: t("lang.doctor.sourceConfig"),
    default: t("lang.doctor.sourceDefault"),
  }[picked.from];
  const label = LOCALE_LABELS[picked.locale];
  if (picked.invalid.length === 0) {
    return { name: t("lang.doctor.name"), status: "ok", detail: t("lang.doctor.ok", { label, source }) };
  }
  return {
    name: t("lang.doctor.name"),
    status: "warn",
    detail: t("lang.doctor.ignored", { values: picked.invalid.join(", "), label, source }),
    fix: t("lang.doctor.fix", { list: SUPPORTED_LOCALES.join(", ") }),
  };
}

export async function runDoctor(env: DoctorEnv): Promise<DoctorCheck[]> {
  const checks = await runCoreChecks(env);
  if (env.language) {
    try {
      checks.push(languageCheck(await env.language()));
    } catch {
      // Informational only: an unreadable file is already reported by the config check.
    }
  }
  if (env.groupPolicy) {
    try {
      checks.push(groupSendCheck(await env.groupPolicy()));
    } catch (error) {
      checks.push({
        name: "Group sends",
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (env.groupRunChecks) {
    try {
      checks.push(...(await env.groupRunChecks()));
    } catch (error) {
      checks.push({
        name: "Group assistant model runs",
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (env.runChecks) {
    try {
      checks.push(...(await env.runChecks()));
    } catch (error) {
      checks.push({
        name: "Assistant runs",
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (env.encryptionChecks) {
    try {
      checks.push(...(await env.encryptionChecks()));
    } catch (error) {
      checks.push({
        name: "Database encryption",
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (env.assistantChecks) {
    try {
      checks.push(...(await env.assistantChecks()));
    } catch (error) {
      checks.push({
        name: "Assistant checks",
        status: "fail",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return checks;
}

async function runCoreChecks(env: DoctorEnv): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  const major = Number.parseInt(env.nodeVersion.replace(/^v/, "").split(".")[0] ?? "0", 10);
  checks.push(
    major >= MIN_NODE_MAJOR
      ? { name: "Node.js", status: "ok", detail: env.nodeVersion }
      : {
          name: "Node.js",
          status: "fail",
          detail: `${env.nodeVersion} (need >= ${MIN_NODE_MAJOR})`,
          fix: `Install Node ${MIN_NODE_MAJOR} or newer.`,
        },
  );

  const dir = await env.statPath(env.stateDir);
  if (!dir.exists) {
    checks.push({
      name: "State directory",
      status: "warn",
      detail: `${env.stateDir} does not exist yet`,
      fix: "It is created on first `wa daemon start` or `wa login`.",
    });
  } else if ((dir.mode & 0o077) !== 0) {
    checks.push({
      name: "State directory",
      status: "fail",
      detail: `${env.stateDir} has mode ${octal(dir.mode)} (expected 0700)`,
      fix: `chmod 700 "${env.stateDir}"`,
    });
  } else {
    checks.push({ name: "State directory", status: "ok", detail: `${env.stateDir} (${octal(dir.mode)})` });
  }

  const config = await env.statPath(env.configPath);
  if (config.exists && (config.mode & 0o077) !== 0) {
    checks.push({
      name: "config.json",
      status: "fail",
      detail: `mode ${octal(config.mode)} (expected 0600)`,
      fix: `chmod 600 "${env.configPath}"`,
    });
  } else {
    checks.push({
      name: "config.json",
      status: "ok",
      detail: config.exists ? `${octal(config.mode)}` : "not created yet (defaults apply)",
    });
  }

  const running = await env.daemonRunning();
  if (!running) {
    checks.push({
      name: "Daemon",
      status: "warn",
      detail: "not running",
      fix: "Run `wa daemon start` (it also starts on demand).",
    });
    return checks;
  }
  checks.push({ name: "Daemon", status: "ok", detail: "running" });
  if (env.supervisionChecks) {
    try {
      checks.push(...(await env.supervisionChecks()));
    } catch (error) {
      checks.push({
        name: "Daemon supervisor",
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    const status = await env.connectionStatus();
    if (status.state === "connected") {
      checks.push({
        name: "WhatsApp session",
        status: "ok",
        detail: `connected as ${status.accountPhone ?? "unknown"}`,
      });
    } else if (status.state === "connecting" || status.state === "reconnecting") {
      checks.push({
        name: "WhatsApp session",
        status: "warn",
        detail: status.state,
        fix: "Wait a few seconds and run `wa status` again.",
      });
    } else {
      checks.push({
        name: "WhatsApp session",
        status: "fail",
        detail: status.state,
        fix: "Run `wa login` and scan the QR code.",
      });
    }
    checks.push({
      name: "Policy",
      status: "ok",
      detail: `mode ${status.mode}${status.dryRun ? " (dry-run)" : ""}${status.mode === "readonly" ? " - agents can only read" : ""}`,
    });
  } catch (error) {
    checks.push({
      name: "WhatsApp session",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      fix: "Run `wa daemon logs` to see why.",
    });
  }
  return checks;
}

/**
 * `wa doctor` line with the group assistant's model runs (last hour and last 24 hours, per group, also counting
 * conversation between people that produced no reply). Observability only: nothing is limited.
 * `[]` when there was no run in the last 24 hours.
 */
export function groupModelRunsCheck(
  traces: readonly {
    group: string;
    name: string;
    startedAt: string;
    modelRuns: number;
    replyChars: number | null;
  }[],
  now: number,
): DoctorCheck[] {
  const hourAgo = now - 3_600_000;
  const byGroup = new Map<string, { name: string; hour: number; day: number; silent: number }>();
  for (const trace of traces) {
    if (trace.modelRuns === 0) continue;
    const at = Date.parse(trace.startedAt);
    if (at < now - 24 * 3_600_000) continue;
    const row = byGroup.get(trace.group) ?? { name: trace.name, hour: 0, day: 0, silent: 0 };
    row.day += trace.modelRuns;
    if (at >= hourAgo) {
      row.hour += trace.modelRuns;
      if (trace.replyChars === null) row.silent += 1;
    }
    byGroup.set(trace.group, row);
  }
  if (byGroup.size === 0) return [];
  const parts = [...byGroup.values()].map(
    (g) => `${g.name}: ${g.hour} in the last hour (${g.silent} burst(s) with no reply), ${g.day} in 24 hours`,
  );
  return [
    {
      name: "Group assistant model runs",
      status: "ok",
      detail: `${parts.join("; ")}; counted only, no limit applies`,
    },
  ];
}
