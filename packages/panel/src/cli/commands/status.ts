import type { Command } from "commander";
import { loadState } from "../../config/index.js";
import type { CliDeps } from "../deps.js";

export function registerStatus(program: Command, deps: CliDeps): void {
  program
    .command("status")
    .description("Show the health of the running panel")
    .action(async () => {
      const state = loadState(deps.environment);
      let body: string;
      try {
        body = await deps.fetchText(`${state.panelUrl}/api/health`);
      } catch {
        throw new Error(`The panel is not running at ${state.panelUrl}. Start it with: wa-panel serve`);
      }
      deps.io.out(JSON.stringify(JSON.parse(body), null, 2));
    });
}
