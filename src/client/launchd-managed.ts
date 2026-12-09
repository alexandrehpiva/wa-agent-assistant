/**
 * Does launchd manage the daemon? It is enough for the LaunchAgent plist to exist: with it installed the CLI NEVER
 * starts a detached daemon on its own. Two owners of the WhatsApp connection knock each other off
 * (`connection_replaced`), and a stray daemon makes the launchd-managed one exit, leaving it on an old build.
 *
 * Three states: `absent` (no plist, or not macOS: the CLI may start a detached daemon as usual), `loaded`
 * (label loaded: the CLI runs `launchctl kickstart`, without `-k`, and waits) and `not_loaded` (plist present but
 * unloaded with `bootout`, which is how a migration deliberately stops the daemon: only `wa daemon start`
 * loads it again; other commands refuse with instructions).
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const LAUNCHD_DEFAULT_LABEL = "com.wa-agent-assistant.daemon";

export type LaunchdState = "absent" | "loaded" | "not_loaded";

export interface LaunchdProbePorts {
  platform: string;
  uid: number;
  launchAgentsDir: string;
  fileExists(path: string): Promise<boolean>;
  /** Runs `launchctl` and returns the exit code. */
  launchctl(args: readonly string[]): Promise<number>;
  /** Runs `launchctl` and returns its stdout (or `null` if it failed). */
  launchctlOutput?(args: readonly string[]): Promise<string | null>;
}

export function realLaunchdPorts(): LaunchdProbePorts {
  const run = promisify(execFile);
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    launchAgentsDir: join(homedir(), "Library", "LaunchAgents"),
    fileExists: (path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    launchctl: (args) =>
      run("launchctl", [...args]).then(
        () => 0,
        (error: { code?: unknown }) => (typeof error.code === "number" ? error.code : 1),
      ),
    launchctlOutput: (args) =>
      run("launchctl", [...args], { timeout: 5000 }).then(
        ({ stdout }) => stdout,
        () => null,
      ),
  };
}

export function launchdPlistPath(label: string, ports: Pick<LaunchdProbePorts, "launchAgentsDir">): string {
  return join(ports.launchAgentsDir, `${label}.plist`);
}

export async function launchdState(
  label: string = LAUNCHD_DEFAULT_LABEL,
  ports: LaunchdProbePorts = realLaunchdPorts(),
): Promise<LaunchdState> {
  if (ports.platform !== "darwin") return "absent";
  if (!(await ports.fileExists(launchdPlistPath(label, ports)))) return "absent";
  return (await ports.launchctl(["print", `gui/${ports.uid}/${label}`])) === 0 ? "loaded" : "not_loaded";
}

/** With the plist installed, launchd owns the daemon (loaded or not): the CLI never starts a stray one. */
export async function isLaunchdManaged(
  label: string = LAUNCHD_DEFAULT_LABEL,
  ports: LaunchdProbePorts = realLaunchdPorts(),
): Promise<boolean> {
  return (await launchdState(label, ports)) !== "absent";
}

/** Pid of the process launchd runs for the label (`pid = N` from `launchctl print`), or `null`. */
export async function launchdJobPid(
  label: string = LAUNCHD_DEFAULT_LABEL,
  ports: LaunchdProbePorts = realLaunchdPorts(),
): Promise<number | null> {
  if (ports.platform !== "darwin" || !ports.launchctlOutput) return null;
  const out = await ports.launchctlOutput(["print", `gui/${ports.uid}/${label}`]);
  const match = out ? /^\s*pid = (\d+)\s*$/m.exec(out) : null;
  return match ? Number(match[1]) : null;
}

export type LaunchdStartResult = "kicked" | "bootstrapped" | "not_loaded" | "absent" | "failed";

/**
 * Asks launchd to start its daemon. `allowBootstrap`: only `wa daemon start` (an explicit request from the owner)
 * loads an unloaded job; other commands get `not_loaded` and the caller says what to run.
 * `kickstart` without `-k` never kills a daemon that is already running.
 */
export async function startLaunchdJob(
  options: { label?: string; allowBootstrap: boolean },
  ports: LaunchdProbePorts = realLaunchdPorts(),
): Promise<LaunchdStartResult> {
  const label = options.label ?? LAUNCHD_DEFAULT_LABEL;
  const state = await launchdState(label, ports);
  if (state === "absent") return "absent";
  const target = `gui/${ports.uid}`;
  if (state === "not_loaded") {
    if (!options.allowBootstrap) return "not_loaded";
    if ((await ports.launchctl(["bootstrap", target, launchdPlistPath(label, ports)])) !== 0) return "failed";
    // `RunAtLoad` starts the daemon on bootstrap; the kickstart below is harmless if it already started.
    await ports.launchctl(["kickstart", `${target}/${label}`]);
    return "bootstrapped";
  }
  return (await ports.launchctl(["kickstart", `${target}/${label}`])) === 0 ? "kicked" : "failed";
}
