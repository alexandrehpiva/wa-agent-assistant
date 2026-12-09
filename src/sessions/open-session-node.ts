/**
 * Real opener behind `wa sessions open`: checks the directory, runs `claude --resume <id>` in it with the owner's
 * terminal (inherited stdio) and asks for a number when several sessions match.
 */
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { processEnv } from "../core/env.js";
import type { SessionOpener } from "./open-session.js";

export const nodeSessionOpener: SessionOpener = {
  dirExists: (dir) => {
    try {
      return existsSync(dir) && statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },
  launch: ({ cwd, sessionId }) =>
    new Promise<number>((resolve, reject) => {
      // While claude runs, Ctrl+C belongs to it (the terminal signals the whole group); wa just waits.
      const ignore = () => undefined;
      process.on("SIGINT", ignore);
      const child = spawn("claude", ["--resume", sessionId], { cwd, stdio: "inherit", env: processEnv() });
      const done = () => process.off("SIGINT", ignore);
      child.on("error", (error) => {
        done();
        reject(error);
      });
      child.on("exit", (code, signal) => {
        done();
        resolve(code ?? (signal ? 1 : 0));
      });
    }),
  askNumber: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = (await rl.question(question)).trim();
      const n = Number.parseInt(answer, 10);
      return /^\d+$/.test(answer) && Number.isInteger(n) ? n : null;
    } finally {
      rl.close();
    }
  },
};
