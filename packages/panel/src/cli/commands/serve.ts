import type { Command } from "commander";
import { loadState } from "../../config/index.js";
import type { CliDeps } from "../deps.js";

export function registerServe(program: Command, deps: CliDeps): void {
  program
    .command("serve")
    .description("Run the panel server on 127.0.0.1 until it is stopped")
    .action(async () => {
      await deps.serve(loadState(deps.environment));
    });
}
