/** `wa doctor` lines for the session browser: name and path, resolvable server, enabled or not. */
import { PLAYWRIGHT_MCP_PACKAGE } from "../core/browser-tools.js";
import { t } from "../i18n/index.js";
import type { BrowserSetup } from "./setup.js";

export interface BrowserDoctorLine {
  name: string;
  status: "ok" | "warn";
  detail: string;
  fix?: string;
}

export function browserDoctorChecks(setup: BrowserSetup): BrowserDoctorLine[] {
  if (!setup.enabled) {
    return [
      {
        name: t("installOps.doctor.sessionBrowser"),
        status: "ok",
        detail: t("installOps.doctor.disabled"),
      },
    ];
  }
  const lines: BrowserDoctorLine[] = [];
  if (setup.browser) {
    lines.push({
      name: t("installOps.doctor.executableName"),
      status: "ok",
      detail: `${setup.browser.name}: ${setup.browser.executablePath}`,
    });
  } else {
    lines.push({
      name: t("installOps.doctor.executableName"),
      status: "warn",
      detail: t("installOps.doctor.executableNotDetected", {
        reason: setup.reason ?? t("installOps.doctor.unknownReason"),
      }),
      fix: t("installOps.doctor.setExecutablePath"),
    });
  }
  if (setup.server) {
    lines.push({
      name: t("installOps.doctor.mcpServerName"),
      status: "ok",
      detail:
        setup.mcpSource === "local"
          ? t("installOps.doctor.localInstall", { package: PLAYWRIGHT_MCP_PACKAGE, dir: setup.paths.dir })
          : t("installOps.doctor.npxInstall", { package: PLAYWRIGHT_MCP_PACKAGE }),
    });
  } else if (setup.browser) {
    lines.push({
      name: t("installOps.doctor.mcpServerName"),
      status: "warn",
      detail: setup.reason ?? t("installOps.doctor.notResolvable"),
      fix: t("installOps.doctor.installNodeForNpx"),
    });
  }
  lines.push({
    name: t("installOps.doctor.sessionBrowser"),
    status: setup.available ? "ok" : "warn",
    detail: setup.available
      ? t("installOps.doctor.enabledAuto")
      : t("installOps.doctor.enabledUnavailable", {
          reason: setup.reason ?? t("installOps.doctor.unknownReason"),
        }),
  });
  return lines;
}
