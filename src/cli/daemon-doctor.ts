/**
 * `wa doctor` supervision checks: is the daemon answering on the socket the launchd one, and does it run the current
 * build? A stray daemon started by a `wa` command while launchd was stopped can keep an old build for hours, and a
 * rebuild plus `launchctl kickstart -k` never reaches it. All I/O goes through `SupervisionEnv`.
 */
import type { LaunchdState } from "../client/launchd-managed.js";
import type { DoctorCheck } from "./doctor.js";

export interface DaemonHealth {
  pid?: number;
  startedAt?: number;
  buildFile?: string;
  buildMtimeMs?: number | null;
}

export interface SupervisionEnv {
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

export async function daemonSupervisionChecks(env: SupervisionEnv): Promise<DoctorCheck[]> {
  const health = await env.health().catch(() => null);
  if (health === null || typeof health.pid !== "number") return [];
  const pid = health.pid;
  const checks: DoctorCheck[] = [];
  const state = await env.launchd().catch((): LaunchdState => "absent");
  const kick = `launchctl kickstart -k gui/$(id -u)/${env.label}`;
  if (state === "absent") {
    checks.push({ name: "Daemon supervisor", status: "ok", detail: `no LaunchAgent; daemon pid ${pid}` });
  } else {
    const jobPid = await env.jobPid().catch(() => null);
    if (jobPid === pid) {
      checks.push({ name: "Daemon supervisor", status: "ok", detail: `launchd (pid ${pid})` });
    } else {
      const job =
        state === "not_loaded"
          ? "the LaunchAgent is unloaded"
          : jobPid === null
            ? "the launchd job is not running"
            : `the launchd job is pid ${jobPid}`;
      checks.push({
        name: "Daemon supervisor",
        status: "fail",
        detail: `the daemon answering the socket (pid ${pid}) runs outside launchd; ${job}. A build and "${kick}" do not reach it.`,
        fix:
          state === "not_loaded"
            ? `Stop it (kill ${pid}) and load the job: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${env.label}.plist`
            : `Restart the launchd job ("${kick}"): the launchd daemon asks the stray one to exit and takes over. Or stop it yourself: kill ${pid}.`,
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
          name: "Daemon build",
          status: "warn",
          detail: `the running daemon is older than dist/ (daemon ${loaded.what} ${env.clock(loaded.at)}, dist built ${env.clock(current)})`,
          fix: `Restart it so it loads the new build: ${kick}`,
        }
      : {
          name: "Daemon build",
          status: "ok",
          detail: `daemon runs the current build (${env.clock(current)})`,
        },
  );
  return checks;
}
