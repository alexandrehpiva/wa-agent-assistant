/**
 * `wa doctor` supervision checks: is the daemon answering on the socket the launchd one, and does it run the current
 * build? A stray daemon started by a `wa` command while launchd was stopped can keep an old build for hours, and a
 * rebuild plus `launchctl kickstart -k` never reaches it. All I/O goes through `SupervisionEnv`.
 */
import type { LaunchdState } from "../client/launchd-managed.js";
import { ServiceManager, type ServiceManagerKind, systemdUnitNameFor } from "../core/systemd.js";
import { t } from "../i18n/index.js";
import type { DoctorCheck } from "./doctor.js";

export interface DaemonHealth {
  pid?: number;
  startedAt?: number;
  buildFile?: string;
  buildMtimeMs?: number | null;
}

export interface SupervisionEnv {
  /** Absent = launchd. `systemd` reads `launchd()` and `jobPid()` as the state and `MainPID` of the user unit. */
  manager?: ServiceManagerKind;
  health(): Promise<DaemonHealth | null>;
  launchd(): Promise<LaunchdState>;
  jobPid(): Promise<number | null>;
  label: string;
  /** mtime (ms) of a file, or `null`. */
  fileMtime(path: string): Promise<number | null>;
  /** Start time of a process (ms), or `null`. */
  processStartMs(pid: number): Promise<number | null>;
  /** `daemon/server.js` of the build next to this CLI (for older daemons that do not report their build). */
  localBuildFile: string | null;
  clock(ms: number): string;
}

/** Slack for clock skew and file copies: a smaller difference does not count as a newer build. */
const BUILD_SLACK_MS = 2000;

async function systemdSupervisorCheck(
  env: SupervisionEnv,
  state: LaunchdState,
  pid: number,
  unit: string,
  restart: string,
): Promise<DoctorCheck> {
  const name = t("cliCore.daemonDoctor.supervisor");
  if (state === "absent") {
    return { name, status: "ok", detail: t("installSystemd.supervisor.noUnit", { pid }) };
  }
  const jobPid = await env.jobPid().catch(() => null);
  if (jobPid === pid)
    return { name, status: "ok", detail: t("installSystemd.supervisor.systemdPid", { pid }) };
  const job =
    state === "not_loaded"
      ? t("installSystemd.supervisor.disabled")
      : jobPid === null
        ? t("installSystemd.supervisor.notRunning")
        : t("installSystemd.supervisor.jobPid", { jobPid });
  return {
    name,
    status: "fail",
    detail: t("installSystemd.supervisor.outsideSystemd", { pid, job, restart }),
    fix:
      state === "not_loaded"
        ? t("installSystemd.supervisor.stopAndEnable", { pid, unit })
        : t("installSystemd.supervisor.restartUnit", { restart, pid }),
  };
}

export async function daemonSupervisionChecks(env: SupervisionEnv): Promise<DoctorCheck[]> {
  const health = await env.health().catch(() => null);
  if (health === null || typeof health.pid !== "number") return [];
  const pid = health.pid;
  const checks: DoctorCheck[] = [];
  const state = await env.launchd().catch((): LaunchdState => "absent");
  const systemd = env.manager === ServiceManager.Systemd;
  const unit = systemd ? systemdUnitNameFor(env.label) : env.label;
  const kick = systemd
    ? `systemctl --user restart ${unit}`
    : `launchctl kickstart -k gui/$(id -u)/${env.label}`;
  if (systemd) {
    checks.push(await systemdSupervisorCheck(env, state, pid, unit, kick));
  } else if (state === "absent") {
    checks.push({
      name: t("cliCore.daemonDoctor.supervisor"),
      status: "ok",
      detail: t("cliCore.daemonDoctor.noLaunchAgent", { pid }),
    });
  } else {
    const jobPid = await env.jobPid().catch(() => null);
    if (jobPid === pid) {
      checks.push({
        name: t("cliCore.daemonDoctor.supervisor"),
        status: "ok",
        detail: t("cliCore.daemonDoctor.launchdPid", { pid }),
      });
    } else {
      const job =
        state === "not_loaded"
          ? t("cliCore.daemonDoctor.unloaded")
          : jobPid === null
            ? t("cliCore.daemonDoctor.jobNotRunning")
            : t("cliCore.daemonDoctor.jobPid", { jobPid });
      checks.push({
        name: t("cliCore.daemonDoctor.supervisor"),
        status: "fail",
        detail: t("cliCore.daemonDoctor.outsideLaunchd", { pid, job, kick }),
        fix:
          state === "not_loaded"
            ? t("cliCore.daemonDoctor.stopAndLoad", { pid, label: env.label })
            : t("cliCore.daemonDoctor.restartJob", { kick, pid }),
      });
    }
  }
  const file = health.buildFile ?? env.localBuildFile;
  const current = file ? await env.fileMtime(file).catch(() => null) : null;
  if (current === null) return checks;
  const loaded =
    typeof health.buildMtimeMs === "number"
      ? { at: health.buildMtimeMs, what: "built" }
      : await (async () => {
          const started = health.startedAt ?? (await env.processStartMs(pid).catch(() => null));
          return started === null ? null : { at: started, what: "started" };
        })();
  if (loaded === null) return checks;
  checks.push(
    current > loaded.at + BUILD_SLACK_MS
      ? {
          name: t("cliCore.daemonDoctor.buildName"),
          status: "warn",
          detail: t("cliCore.daemonDoctor.olderBuild", {
            what:
              loaded.what === "built"
                ? t("cliCore.daemonDoctor.whatBuilt")
                : t("cliCore.daemonDoctor.whatStarted"),
            loadedAt: env.clock(loaded.at),
            builtAt: env.clock(current),
          }),
          fix: t("cliCore.daemonDoctor.restartNewBuild", { kick }),
        }
      : {
          name: t("cliCore.daemonDoctor.buildName"),
          status: "ok",
          detail: t("cliCore.daemonDoctor.currentBuild", { time: env.clock(current) }),
        },
  );
  return checks;
}
