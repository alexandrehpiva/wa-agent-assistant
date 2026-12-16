import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { childProcessEnv, loadState, systemdUserDir } from "../../config/index.js";
import type { CliDeps } from "../deps.js";
import { renderPlist, SERVICE_LABEL } from "../plist.js";
import { renderUnit, SYSTEMD_UNIT_NAME } from "../systemd-unit.js";
import { windowsMountWarnings } from "../windows-mount.js";

const SYSTEMD_UNIT_RESTART_SECONDS = 5;

type ServiceManager = "launchd" | "systemd";

/** The service manager of the platform; Windows (and anything else) has none, the answer there is WSL2. */
function managerOf(platform: NodeJS.Platform): ServiceManager {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  throw new Error(
    `The background service is not available on ${platform}. On Windows, use WSL2: install Ubuntu and run wa-panel inside it.`,
  );
}

const SYSTEMD_UNAVAILABLE_HELP = [
  "The systemd user manager is not running, so the service cannot be installed.",
  "In WSL2: add these lines to /etc/wsl.conf, then run `wsl --shutdown` in Windows and open the distribution again:",
  "  [boot]",
  "  systemd=true",
  "On Linux: sign in with a user session, and run `loginctl enable-linger $USER` to keep the service running after you sign out.",
  "Without systemd, run `wa-panel serve` in a terminal (or under tmux or nohup).",
].join("\n");

export function unitPathOf(deps: CliDeps): string {
  return join(systemdUserDir(deps.environment), SYSTEMD_UNIT_NAME);
}

export function plistPathOf(deps: CliDeps): string {
  return join(deps.environment.homeDir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export function registerService(program: Command, deps: CliDeps): void {
  const service = program
    .command("service")
    .description(
      "Run the panel in the background: a LaunchAgent on macOS, a systemd user service on Linux and WSL2",
    );
  const domain = `gui/${deps.uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const env = childProcessEnv({});
  const systemctl = (...args: string[]): Promise<number> =>
    deps.runner("systemctl", ["--user", ...args], env);
  /** A probe: only the exit code matters, so the program prints nothing to the terminal. */
  const probeSystemctl = (...args: string[]): Promise<number> =>
    deps.runner("systemctl", ["--user", ...args], env, { quiet: true });
  /** The exit code, or -1 when the program is missing: a service that cannot be asked is not running. */
  const quietly = (run: Promise<number>): Promise<number> => run.catch(() => -1);

  async function installSystemd(): Promise<void> {
    if (deps.entryScript.endsWith(".ts")) {
      throw new Error("Run `pnpm build` and install the service from the built CLI (dist/cli/main.js).");
    }
    const state = loadState(deps.environment);
    if ((await quietly(probeSystemctl("show-environment"))) !== 0) throw new Error(SYSTEMD_UNAVAILABLE_HELP);
    const unitPath = unitPathOf(deps);
    mkdirSync(join(unitPath, ".."), { recursive: true });
    mkdirSync(state.paths.logs, { recursive: true, mode: 0o700 });
    const environment: Record<string, string> = { WA_PANEL_HOME: state.paths.dir };
    if (deps.environment.path !== null) environment.PATH = deps.environment.path;
    const unit = renderUnit({
      description: "wa-panel: local panel for the assistant's self chat",
      execStart: [deps.nodeBinary, deps.entryScript, "serve"],
      workingDirectory: state.paths.dir,
      stdoutPath: join(state.paths.logs, "panel.out.log"),
      stderrPath: join(state.paths.logs, "panel.err.log"),
      environment,
      restartSeconds: SYSTEMD_UNIT_RESTART_SECONDS,
    });
    const previous = existsSync(unitPath) ? readFileSync(unitPath, "utf8") : null;
    writeFileSync(unitPath, unit);
    if ((await systemctl("daemon-reload")) !== 0) throw new Error("systemctl could not reload its units.");
    if ((await systemctl("enable", "--now", SYSTEMD_UNIT_NAME)) !== 0) {
      throw new Error("systemctl could not start the service. See: systemctl --user status wa-panel");
    }
    if (previous !== null && previous !== unit) await systemctl("restart", SYSTEMD_UNIT_NAME);
    if (deps.environment.wsl === true) {
      for (const warning of windowsMountWarnings({
        stateDir: state.paths.dir,
        daemonSocket: state.config.daemonSocket,
      })) {
        deps.io.err(warning);
      }
    }
    deps.io.out(`Service installed: ${unitPath}`);
    deps.io.out(`Logs: ${state.paths.logs}`);
  }

  async function uninstallSystemd(): Promise<void> {
    await quietly(systemctl("disable", "--now", SYSTEMD_UNIT_NAME));
    const unitPath = unitPathOf(deps);
    if (existsSync(unitPath)) rmSync(unitPath);
    await quietly(systemctl("daemon-reload"));
    deps.io.out("Service removed. The state directory and the database were kept.");
  }

  async function statusSystemd(): Promise<void> {
    if ((await quietly(systemctl("is-active", SYSTEMD_UNIT_NAME))) === 0) {
      deps.io.out(`The service is active: ${unitPathOf(deps)}`);
    } else {
      deps.io.out("The service is not active.");
    }
  }

  service
    .command("install")
    .description(
      `Write ${SERVICE_LABEL}.plist (macOS) or ${SYSTEMD_UNIT_NAME} (Linux) and load it; the panel then starts at login`,
    )
    .action(async () => {
      if (managerOf(deps.platform) === "systemd") return installSystemd();
      if (deps.entryScript.endsWith(".ts")) {
        throw new Error("Run `pnpm build` and install the service from the built CLI (dist/cli/main.js).");
      }
      const state = loadState(deps.environment);
      const plistPath = plistPathOf(deps);
      mkdirSync(join(plistPath, ".."), { recursive: true });
      mkdirSync(state.paths.logs, { recursive: true, mode: 0o700 });
      const environment: Record<string, string> = { WA_PANEL_HOME: state.paths.dir };
      if (deps.environment.path !== null) environment.PATH = deps.environment.path;
      writeFileSync(
        plistPath,
        renderPlist({
          label: SERVICE_LABEL,
          programArguments: [deps.nodeBinary, deps.entryScript, "serve"],
          workingDirectory: state.paths.dir,
          stdoutPath: join(state.paths.logs, "panel.out.log"),
          stderrPath: join(state.paths.logs, "panel.err.log"),
          environment,
        }),
      );
      await deps.runner("launchctl", ["bootout", target], env);
      const code = await deps.runner("launchctl", ["bootstrap", domain, plistPath], env);
      if (code !== 0) throw new Error(`launchctl could not load the service (exit code ${code}).`);
      deps.io.out(`Service installed: ${plistPath}`);
      deps.io.out(`Logs: ${state.paths.logs}`);
    });

  service
    .command("uninstall")
    .description("Unload the service (LaunchAgent or systemd user unit) and remove its definition")
    .action(async () => {
      if (managerOf(deps.platform) === "systemd") return uninstallSystemd();
      await deps.runner("launchctl", ["bootout", target], env);
      const plistPath = plistPathOf(deps);
      if (existsSync(plistPath)) rmSync(plistPath);
      deps.io.out("Service removed. The state directory and the database were kept.");
    });

  service
    .command("status")
    .description("Show whether the service is loaded (macOS) or active (Linux)")
    .action(async () => {
      if (managerOf(deps.platform) === "systemd") return statusSystemd();
      const code = await deps.runner("launchctl", ["print", target], env);
      if (code !== 0) deps.io.out("The service is not loaded.");
    });
}
