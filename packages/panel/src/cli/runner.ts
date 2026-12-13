import { spawn } from "node:child_process";
import type { CommandRunner } from "./deps.js";

export const spawnRunner: CommandRunner = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
