import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { childProcessEnv, loadState } from "../../config/index.js";
import type { CliDeps } from "../deps.js";
import { renderPlist, SERVICE_LABEL } from "../plist.js";

function requireMac(platform: NodeJS.Platform): void {
  if (platform !== "darwin")
    throw new Error("The background service is only available on macOS (LaunchAgent).");
}

export function plistPathOf(deps: CliDeps): string {
  return join(deps.environment.homeDir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export function registerService(program: Command, deps: CliDeps): void {
  const service = program
    .command("service")
    .description("Run the panel in the background as a macOS LaunchAgent");
  const domain = `gui/${deps.uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const env = childProcessEnv({});

  service
    .command("install")
    .description(`Write ${SERVICE_LABEL}.plist and load it; the panel then starts at login`)
    .action(async () => {
      requireMac(deps.platform);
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
    .description("Unload the LaunchAgent and remove its definition")
    .action(async () => {
      requireMac(deps.platform);
      await deps.runner("launchctl", ["bootout", target], env);
      const plistPath = plistPathOf(deps);
      if (existsSync(plistPath)) rmSync(plistPath);
      deps.io.out("Service removed. The state directory and the database were kept.");
    });

  service
    .command("status")
    .description("Show whether the LaunchAgent is loaded")
    .action(async () => {
      requireMac(deps.platform);
      const code = await deps.runner("launchctl", ["print", target], env);
      if (code !== 0) deps.io.out("The service is not loaded.");
    });
}
