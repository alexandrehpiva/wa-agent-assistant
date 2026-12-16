import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.js";
import { buildProgram } from "../../src/cli/program.js";
import { mkTempDir } from "./server-mongo.js";

export interface RunnerCall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface CliHarness {
  homeDir: string;
  stateDir: string;
  out: string[];
  err: string[];
  calls: RunnerCall[];
  served: string[];
  deps: CliDeps;
  run(...args: string[]): Promise<void>;
}

/** The CLI over a temporary home, with a recording command runner (nothing is executed). */
export function buildCliHarness(
  overrides: Partial<CliDeps> = {},
  exitCodes: Record<string, number> = {},
): CliHarness {
  const homeDir = mkTempDir("wa-panel-cli");
  const stateDir = join(homeDir, "state");
  const out: string[] = [];
  const err: string[] = [];
  const calls: RunnerCall[] = [];
  const served: string[] = [];
  const deps: CliDeps = {
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    runner: async (command, args, env) => {
      calls.push({ command, args, env });
      return exitCodes[`${command} ${args[0]}`] ?? 0;
    },
    environment: { homeDir, panelHome: stateDir, agentSocket: null, path: "/usr/local/bin:/usr/bin" },
    platform: "darwin",
    uid: 501,
    composeFile: "/opt/panel/compose.yaml",
    entryScript: "/opt/panel/dist/cli/main.js",
    nodeBinary: "/usr/local/bin/node",
    serve: async (state) => {
      served.push(state.paths.dir);
    },
    fetchText: async () => JSON.stringify({ ok: true }),
    ...overrides,
  };
  return {
    homeDir,
    stateDir,
    out,
    err,
    calls,
    served,
    deps,
    run: async (...args) => {
      await buildProgram(deps).parseAsync(args, { from: "user" });
    },
  };
}
