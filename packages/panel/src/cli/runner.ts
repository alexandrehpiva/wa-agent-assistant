import { type StdioOptions, spawn } from "node:child_process";
import type { CommandRunner, RunOptions } from "./deps.js";

/** Terminal attached by default; nothing attached for a quiet probe. */
export function stdioFor(options: RunOptions | undefined): StdioOptions {
  return options?.quiet === true ? "ignore" : "inherit";
}

export const spawnRunner: CommandRunner = (command, args, env, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: stdioFor(options) });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
