import { childProcessEnv, type PanelState } from "../config/index.js";

/** The compose project of the panel. Tests use their own project name; this one is the default of an installed panel. */
export const COMPOSE_PROJECT = "wa-agent-panel";

export function composeArguments(composeFile: string, ...rest: string[]): string[] {
  return ["compose", "-p", COMPOSE_PROJECT, "-f", composeFile, ...rest];
}

/** Where compose finds the credentials file and which host port the container takes. */
export function composeEnvironment(state: PanelState): NodeJS.ProcessEnv {
  return childProcessEnv({
    WA_PANEL_HOME: state.paths.dir,
    WA_PANEL_MONGO_PORT: String(state.config.mongoPort),
  });
}
