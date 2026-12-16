import type { Command } from "commander";
import { ensureState } from "../../config/index.js";
import type { CliDeps } from "../deps.js";
import { windowsMountWarnings } from "../windows-mount.js";

export function registerSetup(program: Command, deps: CliDeps): void {
  program
    .command("setup")
    .description("Create the state directory, the local secrets and the default configuration")
    .action(() => {
      const state = ensureState(deps.environment);
      const { io } = deps;
      if (deps.environment.wsl === true) {
        for (const warning of windowsMountWarnings({
          stateDir: state.paths.dir,
          daemonSocket: state.config.daemonSocket,
        })) {
          io.err(warning);
        }
      }
      io.out(`State directory: ${state.paths.dir}`);
      io.out(`Configuration:   ${state.paths.config}`);
      io.out(`Agent access:    ${state.paths.agentFile} (URL and token for the assistant adapter)`);
      io.out("");
      io.out("Setup is safe to run again: nothing that exists is overwritten.");
      io.out("Next steps:");
      io.out("  1. wa-panel db up     start the MongoDB container");
      io.out("  2. wa-panel serve     run the panel (or: wa-panel service install)");
      io.out("  3. wa-panel open      open it in your browser, signed in");
    });
}
