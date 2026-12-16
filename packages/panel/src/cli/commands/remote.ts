import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { loadState, saveRemoteAccess, systemdUserDir } from "../../config/index.js";
import type { CliDeps } from "../deps.js";
import { SERVICE_LABEL } from "../plist.js";
import { SYSTEMD_UNIT_NAME } from "../systemd-unit.js";

function list(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ");
}

/** How to restart the panel so it reads the new addresses, by platform. */
function restartHint(deps: CliDeps): string {
  if (deps.platform === "darwin") {
    return `Restart the panel to apply: launchctl kickstart -k gui/${deps.uid}/${SERVICE_LABEL}`;
  }
  const unitInstalled =
    deps.platform === "linux" && existsSync(join(systemdUserDir(deps.environment), SYSTEMD_UNIT_NAME));
  return unitInstalled
    ? "Restart the panel to apply: systemctl --user restart wa-panel"
    : "Restart the panel to apply: stop wa-panel serve and start it again";
}

export function registerRemote(program: Command, deps: CliDeps): void {
  const remote = program
    .command("remote")
    .description("Extra addresses the panel answers to, behind an HTTPS proxy such as tailscale serve");

  remote
    .command("set")
    .description(
      "Accept exactly these hosts (replaces the list), and optionally sign these Tailscale users in",
    )
    .requiredOption("--host <host...>", "host[:port], for example name.example.ts.net:10000")
    .option(
      "--owner-login <login...>",
      "Tailscale login names that sign in as the owner without a token (replaces the list; omitted keeps it)",
    )
    .action((options: { host: string[]; ownerLogin?: string[] }) => {
      const state = loadState(deps.environment);
      const ownerLogins = options.ownerLogin ?? state.config.tailnetOwnerLogins;
      saveRemoteAccess({ hosts: options.host, ownerLogins }, deps.environment);
      deps.io.out(`Remote addresses: ${list(options.host)}`);
      deps.io.out(`Tailnet owner logins: ${list(ownerLogins)}`);
      deps.io.out(restartHint(deps));
    });

  remote
    .command("off")
    .description("Answer on loopback only (the default) and turn the Tailscale identity sign-in off")
    .action(() => {
      loadState(deps.environment);
      saveRemoteAccess({ hosts: [], ownerLogins: [] }, deps.environment);
      deps.io.out("Remote addresses: none");
      deps.io.out("Tailnet owner logins: none");
      deps.io.out(restartHint(deps));
    });

  remote
    .command("status")
    .description("Show the configured remote addresses and owner logins")
    .action(() => {
      const { config } = loadState(deps.environment);
      deps.io.out(`Remote addresses: ${list(config.remoteHosts)}`);
      deps.io.out(`Tailnet owner logins: ${list(config.tailnetOwnerLogins)}`);
    });
}
