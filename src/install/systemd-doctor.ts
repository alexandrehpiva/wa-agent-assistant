/**
 * `wa doctor` lines for the systemd user unit (the Linux replacement of the LaunchAgent lines): WSL generation
 * (inside WSL only), whether `systemctl --user` works, and whether the unit is installed, current and enabled.
 * Missing systemd is a `warn`, not a `fail`: the daemon still runs detached, it just is not supervised.
 */
import type { DoctorCheck } from "../cli/doctor.js";
import { isEnabled } from "../core/systemd.js";
import { t } from "../i18n/index.js";
import type { InstallEnv } from "./ports.js";
import { desiredSystemdUnit, systemdUnitHash } from "./systemd-unit.js";

export type WslGeneration = "wsl2" | "wsl1" | "unknown";

/**
 * Tells WSL1 from WSL2 by the text of `/proc/version`. [not verified on a real WSL] WSL2 kernels are named
 * `...-microsoft-standard` (newer ones end in `-WSL2`); the WSL1 string carries a capital `Microsoft`.
 */
export function wslGeneration(procVersion: string | null): WslGeneration {
  if (procVersion === null) return "unknown";
  if (/microsoft-standard|WSL2/.test(procVersion)) return "wsl2";
  return /Microsoft/.test(procVersion) ? "wsl1" : "unknown";
}

async function wslCheck(install: InstallEnv): Promise<DoctorCheck> {
  const name = t("installSystemd.doctor.wslName");
  const text = await (install.readProcVersion?.() ?? Promise.resolve(null)).catch(() => null);
  const generation = wslGeneration(text);
  if (generation === "wsl2") return { name, status: "ok", detail: t("installSystemd.doctor.wsl2") };
  if (generation === "wsl1") {
    return {
      name,
      status: "warn",
      detail: t("installSystemd.doctor.wsl1"),
      fix: t("installSystemd.doctor.wsl1Fix"),
    };
  }
  return { name, status: "ok", detail: t("installSystemd.doctor.wslUnknown") };
}

export async function systemdDoctorChecks(install: InstallEnv, label: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  if (install.inWsl) checks.push(await wslCheck(install));
  const systemctl = install.systemctl;
  const session = systemctl ? await systemctl.userSessionAvailable().catch(() => false) : false;
  const sessionName = t("installSystemd.doctor.sessionName");
  checks.push(
    session
      ? { name: sessionName, status: "ok", detail: t("installSystemd.doctor.sessionOk") }
      : {
          name: sessionName,
          status: "warn",
          detail: t(
            install.inWsl
              ? "installSystemd.doctor.sessionUnavailableWsl"
              : "installSystemd.doctor.sessionUnavailableLinux",
          ),
          fix: t(
            install.inWsl ? "installSystemd.doctor.sessionFixWsl" : "installSystemd.doctor.sessionFixLinux",
          ),
        },
  );

  const unit = desiredSystemdUnit(install, label);
  const existing = await install.fs.readText(unit.path);
  const unitName = t("installSystemd.doctor.unitName");
  if (existing === null) {
    checks.push({
      name: unitName,
      status: "warn",
      detail: t("installSystemd.doctor.unitNotInstalled", { path: unit.path }),
      fix: t("installSystemd.doctor.runWaInstall"),
    });
  } else if (systemdUnitHash(existing) !== unit.hash) {
    checks.push({
      name: unitName,
      status: "warn",
      detail: t("installSystemd.doctor.unitDiffers"),
      fix: t("installSystemd.doctor.runWaInstallRefresh"),
    });
  } else {
    checks.push({
      name: unitName,
      status: "ok",
      detail: t("installSystemd.doctor.unitUpToDate", { hash: unit.hash.slice(0, 12) }),
    });
  }

  if (existing !== null && session && systemctl) {
    const state = await systemctl.show(unit.name).catch(() => null);
    const stateName = t("installSystemd.doctor.stateName");
    checks.push(
      isEnabled(state)
        ? {
            name: stateName,
            status: "ok",
            detail: `${state?.activeState ?? "enabled"}${state?.mainPid ? ` (pid ${state.mainPid})` : ""}`,
          }
        : {
            name: stateName,
            status: "warn",
            detail: t("installSystemd.doctor.notEnabled"),
            fix: t("installSystemd.doctor.runWaInstall"),
          },
    );
  }
  return checks;
}
