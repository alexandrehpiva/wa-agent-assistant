/**
 * The systemd user-unit branch of `wa install` / `wa uninstall` / `wa install status`: the Linux counterpart of the
 * launchd steps in `installer.ts`, with the same idempotency (an identical, enabled unit is neither rewritten nor
 * restarted). It only talks to the world through `InstallEnv` (`fs`, `systemctl`).
 */
import { dirname } from "node:path";
import { isEnabled, ServiceManager, type SystemctlPort } from "../core/systemd.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import type { InstallEnv } from "./ports.js";
import { desiredSystemdUnit, systemdUnitHash } from "./systemd-unit.js";

export interface ServicePlanStep {
  description: string;
  command?: string;
}

export function usesSystemd(env: InstallEnv): boolean {
  return env.serviceManager === ServiceManager.Systemd;
}

export function systemctlOf(env: InstallEnv): SystemctlPort {
  if (!env.systemctl)
    throw new WaError("INTERNAL", "systemctl port is required for the systemd service manager.");
  return env.systemctl;
}

/** Plan of the service steps for `--dry-run`: it calls no side-effect port and needs no running systemd. */
export function planSystemdSteps(env: InstallEnv, label: string): ServicePlanStep[] {
  const unit = desiredSystemdUnit(env, label);
  return [
    {
      description: t("installSystemd.plan.writeUnit", { path: unit.path, hash: unit.hash.slice(0, 12) }),
    },
    { description: t("installSystemd.plan.reload"), command: "systemctl --user daemon-reload" },
    { description: t("installSystemd.plan.enable"), command: `systemctl --user enable --now ${unit.name}` },
    {
      description: t("installSystemd.plan.restartIfChanged"),
      command: `systemctl --user restart ${unit.name}`,
    },
  ];
}

/**
 * Fails, before anything is written, when `systemctl --user` does not work, with the steps that fix it. Without
 * systemd the daemon still runs detached (`wa daemon start`), but nothing restarts it or starts it at login.
 */
export async function assertSystemdAvailable(env: InstallEnv): Promise<void> {
  if (await systemctlOf(env).userSessionAvailable()) return;
  throw new WaError(
    "INVALID_INPUT",
    t(env.inWsl ? "installSystemd.unavailable.wsl" : "installSystemd.unavailable.linux"),
    { reason: "systemd_unavailable" },
  );
}

export interface SystemdInstallResult {
  path: string;
  changed: boolean;
}

/** Writes the unit and enables it. Changed unit = reload + enable, and restart when it was already running. */
export async function installSystemdUnit(
  env: InstallEnv,
  label: string,
  actions: string[],
): Promise<SystemdInstallResult> {
  const systemctl = systemctlOf(env);
  const unit = desiredSystemdUnit(env, label);
  const existing = await env.fs.readText(unit.path);
  const identical = existing !== null && systemdUnitHash(existing) === unit.hash;
  const state = await systemctl.show(unit.name);
  if (!identical) {
    await env.fs.mkdir(dirname(unit.path), 0o755).catch(() => undefined);
    await env.fs.writeText(unit.path, unit.content, 0o644);
    actions.push(t("installOps.installer.wrotePlist", { path: unit.path }));
    await systemctl.daemonReload();
    await systemctl.enableNow(unit.name);
    if (state?.activeState === "active") {
      await systemctl.restart(unit.name);
      actions.push(t("installSystemd.actions.restartedChanged"));
    }
    actions.push(t("installSystemd.actions.enabledNow"));
  } else if (!isEnabled(state)) {
    await systemctl.enableNow(unit.name);
    actions.push(t("installSystemd.actions.enabledNotLoaded"));
  } else {
    actions.push(t("installSystemd.actions.alreadyUpToDate"));
  }
  return { path: unit.path, changed: !identical };
}

/** Disables and stops the unit, removes its file and reloads systemd. The configuration is not touched here. */
export async function uninstallSystemdUnit(env: InstallEnv, label: string, actions: string[]): Promise<void> {
  const systemctl = systemctlOf(env);
  const unit = desiredSystemdUnit(env, label);
  const state = await systemctl.show(unit.name);
  if (isEnabled(state) || state?.activeState === "active") {
    await systemctl.disableNow(unit.name);
    actions.push("systemctl --user disable --now");
  }
  if ((await env.fs.readText(unit.path)) !== null) {
    await env.fs.remove(unit.path);
    actions.push(t("installOps.installer.removedPath", { path: unit.path }));
    await systemctl.daemonReload().catch(() => undefined);
  }
}

export interface SystemdServiceStatus {
  path: string;
  present: boolean;
  upToDate: boolean;
  /** Same shape as the launchd status: `loaded` = enabled, `state` = active/sub state, `pid` = main pid. */
  service: { loaded: boolean; state?: string; pid?: number };
}

export async function systemdServiceStatus(env: InstallEnv, label: string): Promise<SystemdServiceStatus> {
  const unit = desiredSystemdUnit(env, label);
  const existing = await env.fs.readText(unit.path);
  const state = await systemctlOf(env).show(unit.name);
  return {
    path: unit.path,
    present: existing !== null,
    upToDate: existing !== null && systemdUnitHash(existing) === unit.hash,
    service: {
      loaded: isEnabled(state),
      ...(state?.activeState ? { state: state.activeState } : {}),
      ...(state?.mainPid ? { pid: state.mainPid } : {}),
    },
  };
}
