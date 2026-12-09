/** `wa doctor` lines for the session browser: name and path, resolvable server, enabled or not. */
import { PLAYWRIGHT_MCP_PACKAGE } from "../core/browser-tools.js";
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
        name: "Session browser",
        status: "ok",
        detail: "disabled (assistant.sessions.browser.enabled is false); sessions have no browser",
      },
    ];
  }
  const lines: BrowserDoctorLine[] = [];
  if (setup.browser) {
    lines.push({
      name: "Session browser executable",
      status: "ok",
      detail: `${setup.browser.name}: ${setup.browser.executablePath}`,
    });
  } else {
    lines.push({
      name: "Session browser executable",
      status: "warn",
      detail: `not detected: ${setup.reason ?? "unknown reason"}`,
      fix: "Set assistant.sessions.browser.executablePath to the path of a Chromium browser.",
    });
  }
  if (setup.server) {
    lines.push({
      name: "Session browser MCP server",
      status: "ok",
      detail:
        setup.mcpSource === "local"
          ? `local install of ${PLAYWRIGHT_MCP_PACKAGE} in ${setup.paths.dir}`
          : `${PLAYWRIGHT_MCP_PACKAGE} via npx (downloaded on first run)`,
    });
  } else if (setup.browser) {
    lines.push({
      name: "Session browser MCP server",
      status: "warn",
      detail: setup.reason ?? "not resolvable",
      fix: "Install Node with npx on the daemon PATH, or the package in ~/.wa-agent/browser/node_modules.",
    });
  }
  lines.push({
    name: "Session browser",
    status: setup.available ? "ok" : "warn",
    detail: setup.available
      ? "enabled: sessions in auto mode get the isolated browser (headless, no login, no stored profile)"
      : `enabled in the configuration, but unavailable: ${setup.reason ?? "unknown reason"}`,
  });
  return lines;
}
