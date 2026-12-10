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
    return { name: t("cliCore.doctor.groupSends"), status: "ok", detail: t("cliCore.doctor.groupsDenied") };
  }
  if (policy.groupSendConfirmation === "always") {
    return {
      name: t("cliCore.doctor.groupSends"),
      status: "warn",
      detail: t("cliCore.doctor.conditionalRelease", { groups: policy.groupsWithoutConfirmation ?? 0 }),
      fix: t("cliCore.doctor.conditionalReleaseFix"),
    };
  }
  return {
    name: t("cliCore.doctor.groupSends"),
    status: "warn",
    detail: t("cliCore.doctor.groupsWithoutConfirmation"),
    fix: t("cliCore.doctor.groupsWithoutConfirmationFix"),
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
        name: t("cliCore.doctor.groupSends"),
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
        name: t("cliCore.doctor.groupModelRuns"),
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
        name: t("cliCore.doctor.assistantRuns"),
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
        name: t("cliCore.doctor.databaseEncryption"),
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
        name: t("cliCore.doctor.assistantChecks"),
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
          detail: t("cliCore.doctor.nodeNeeds", { version: env.nodeVersion, min: MIN_NODE_MAJOR }),
          fix: t("cliCore.doctor.installNode", { min: MIN_NODE_MAJOR }),
        },
  );

  const dir = await env.statPath(env.stateDir);
  if (!dir.exists) {
    checks.push({
      name: t("cliCore.doctor.stateDirectory"),
      status: "warn",
      detail: t("cliCore.doctor.missingDir", { dir: env.stateDir }),
      fix: t("cliCore.doctor.createdOnFirstStart"),
    });
  } else if ((dir.mode & 0o077) !== 0) {
    checks.push({
      name: t("cliCore.doctor.stateDirectory"),
      status: "fail",
      detail: t("cliCore.doctor.dirMode", { dir: env.stateDir, mode: octal(dir.mode) }),
      fix: `chmod 700 "${env.stateDir}"`,
    });
  } else {
    checks.push({
      name: t("cliCore.doctor.stateDirectory"),
      status: "ok",
      detail: `${env.stateDir} (${octal(dir.mode)})`,
    });
  }

  const config = await env.statPath(env.configPath);
  if (config.exists && (config.mode & 0o077) !== 0) {
    checks.push({
      name: "config.json",
      status: "fail",
      detail: t("cliCore.doctor.configMode", { mode: octal(config.mode) }),
      fix: `chmod 600 "${env.configPath}"`,
    });
  } else {
    checks.push({
      name: "config.json",
      status: "ok",
      detail: config.exists ? `${octal(config.mode)}` : t("cliCore.doctor.notCreatedYet"),
    });
  }

  const running = await env.daemonRunning();
  if (!running) {
    checks.push({
      name: t("cliCore.doctor.daemon"),
      status: "warn",
      detail: t("cliCore.doctor.notRunning"),
      fix: t("cliCore.doctor.startOnDemand"),
    });
    return checks;
  }
  checks.push({ name: t("cliCore.doctor.daemon"), status: "ok", detail: t("cliCore.doctor.running") });
  if (env.supervisionChecks) {
    try {
      checks.push(...(await env.supervisionChecks()));
    } catch (error) {
      checks.push({
        name: t("cliCore.doctor.supervisor"),
        status: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    const status = await env.connectionStatus();
    if (status.state === "connected") {
      checks.push({
        name: t("cliCore.doctor.whatsappSession"),
        status: "ok",
        detail: t("cliCore.doctor.connectedAs", {
          account: status.accountPhone ?? t("cliCore.doctor.unknownAccount"),
        }),
      });
    } else if (status.state === "connecting" || status.state === "reconnecting") {
      checks.push({
        name: t("cliCore.doctor.whatsappSession"),
        status: "warn",
        detail: status.state,
        fix: t("cliCore.doctor.waitAndStatus"),
      });
    } else {
      checks.push({
        name: t("cliCore.doctor.whatsappSession"),
        status: "fail",
        detail: status.state,
        fix: t("cliCore.doctor.loginScan"),
      });
    }
    checks.push({
      name: t("cliCore.doctor.policy"),
      status: "ok",
      detail: t("cliCore.doctor.policyDetail", {
        mode: status.mode,
        dryRun: status.dryRun ? t("cliCore.doctor.dryRunSuffix") : "",
        readonlyNote: status.mode === "readonly" ? t("cliCore.doctor.readonlyNote") : "",
      }),
    });
  } catch (error) {
    checks.push({
      name: t("cliCore.doctor.whatsappSession"),
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      fix: t("cliCore.doctor.seeLogs"),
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
  const parts = [...byGroup.values()].map((g) =>
    t("cliCore.doctor.groupRunsLine", { name: g.name, hour: g.hour, silent: g.silent, day: g.day }),
  );
  return [
    {
      name: t("cliCore.doctor.groupModelRuns"),
      status: "ok",
      detail: t("cliCore.doctor.groupRunsSummary", { parts: parts.join("; ") }),
    },
  ];
}
