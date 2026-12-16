/**
 * Does a systemd user unit manage the daemon? The Linux counterpart of `launchd-managed.ts`, with the same rule: it is
 * enough for the unit file to exist; with it installed the CLI NEVER starts a detached daemon on its own (two owners
 * of the WhatsApp connection knock each other off with `connection_replaced`).
 *
 * Three states, the same words as launchd: `absent` (no unit file: the CLI may start a detached daemon as usual),
 * `loaded` (unit enabled: the CLI runs `systemctl --user start`, which never restarts a running daemon) and
 * `not_loaded` (unit file present but disabled, which is how `systemctl --user disable --now` deliberately stops the
 * daemon: only `wa daemon start` enables it again; other commands refuse with instructions).
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createSystemctlPort,
  isEnabled,
  SYSTEMD_DEFAULT_UNIT,
  type SystemctlPort,
  type SystemctlStopPort,
  systemdUnitFile,
  systemdUnitNameFor,
  userUnitsDirFor,
} from "../core/systemd.js";
import type { LaunchdStartResult, LaunchdState } from "./launchd-managed.js";

export interface SystemdProbePorts {
  userUnitsDir: string;
  fileExists(path: string): Promise<boolean>;
  systemctl: Pick<SystemctlPort, "show" | "start" | "enableNow"> & Partial<SystemctlStopPort>;
}

export function realSystemdPorts(): SystemdProbePorts {
  const run = promisify(execFile);
  return {
    userUnitsDir: userUnitsDirFor(),
    fileExists: (path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    systemctl: createSystemctlPort((command, args) =>
      run(command, args, { timeout: 15_000, maxBuffer: 1024 * 1024 }),
    ),
  };
}

function unitPathOf(unit: string, ports: Pick<SystemdProbePorts, "userUnitsDir">): string {
  return join(ports.userUnitsDir, systemdUnitFile(unit));
}

export async function systemdState(
  unit: string = SYSTEMD_DEFAULT_UNIT,
  ports: SystemdProbePorts = realSystemdPorts(),
): Promise<LaunchdState> {
  if (!(await ports.fileExists(unitPathOf(unit, ports)))) return "absent";
  return isEnabled(await ports.systemctl.show(unit)) ? "loaded" : "not_loaded";
}

/** With the unit installed, systemd owns the daemon (enabled or not): the CLI never starts a stray one. */
export async function isSystemdManaged(
  unit: string = SYSTEMD_DEFAULT_UNIT,
  ports: SystemdProbePorts = realSystemdPorts(),
): Promise<boolean> {
  return (await systemdState(unit, ports)) !== "absent";
}

/** Pid of the process systemd runs for the unit (`MainPID`), or `null`. */
export async function systemdJobPid(
  unit: string = SYSTEMD_DEFAULT_UNIT,
  ports: SystemdProbePorts = realSystemdPorts(),
): Promise<number | null> {
  const state = await ports.systemctl.show(unit);
  return state !== null && state.activeState !== "inactive" && state.activeState !== "failed"
    ? state.mainPid
    : null;
}

/**
 * Asks systemd to start its daemon. `allowBootstrap`: only `wa daemon start` (an explicit request from the owner)
 * enables a disabled unit; other commands get `not_loaded` and the caller says what to run.
 * `systemctl start` never restarts a daemon that is already running.
 */
export async function startSystemdJob(
  options: { label?: string; allowBootstrap: boolean },
  ports: SystemdProbePorts = realSystemdPorts(),
): Promise<LaunchdStartResult> {
  const unit = systemdUnitNameFor(options.label ?? SYSTEMD_DEFAULT_UNIT);
  const state = await systemdState(unit, ports);
  if (state === "absent") return "absent";
  try {
    if (state === "not_loaded") {
      if (!options.allowBootstrap) return "not_loaded";
      await ports.systemctl.enableNow(unit);
      return "bootstrapped";
    }
    await ports.systemctl.start(unit);
    return "kicked";
  } catch {
    return "failed";
  }
}

/** What `stopSystemdJob` found: no unit, a unit with nothing running, or a unit that was stopped through systemd. */
export type SystemdStopResult = "absent" | "not_active" | "stopped";

/**
 * Stops the daemon through systemd when its unit exists and is active (or waiting to restart after a crash). Going
 * through systemd, not through a signal, is what keeps `Restart=on-failure` from bringing the daemon back. A unit
 * with nothing active returns `not_active` and the caller falls back to its usual pid and socket logic.
 */
export async function stopSystemdJob(
  unit: string = SYSTEMD_DEFAULT_UNIT,
  ports: SystemdProbePorts = realSystemdPorts(),
): Promise<SystemdStopResult> {
  if (!(await ports.fileExists(unitPathOf(unit, ports)))) return "absent";
  const state = await ports.systemctl.show(unit);
  if (state === null || state.activeState === "inactive" || state.activeState === "failed")
    return "not_active";
  if (ports.systemctl.stop === undefined) return "not_active";
  await ports.systemctl.stop(unit);
  return "stopped";
}
