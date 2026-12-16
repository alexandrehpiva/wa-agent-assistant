import type { Environment, PanelState } from "../config/index.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

/** `quiet`: the program writes nothing to the terminal (a probe: only its exit code matters). */
export interface RunOptions {
  quiet?: boolean;
}

/** Runs a program with the terminal attached (unless `quiet`) and resolves with its exit code. */
export type CommandRunner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: RunOptions,
) => Promise<number>;

export interface CliDeps {
  io: CliIo;
  runner: CommandRunner;
  environment: Environment;
  platform: NodeJS.Platform;
  /** Numeric id of the OS user (launchd domain `gui/<uid>`). */
  uid: number;
  /** Path of the compose file of the package. */
  composeFile: string;
  /** Path of the built CLI entry point, used by the service definition. */
  entryScript: string;
  /** Path of the node binary that runs the CLI. */
  nodeBinary: string;
  /** Runs the server until it is stopped. */
  serve(state: PanelState): Promise<void>;
  /** GET a URL and return the response body; rejects when nothing answers. */
  fetchText(url: string): Promise<string>;
}
