#!/usr/bin/env node
import { getuid } from "node:process";
import { fileURLToPath } from "node:url";
import { readEnvironment } from "../config/index.js";
import { composeFilePath, runServe, wiring } from "../main/index.js";
import { buildProgram } from "./program.js";
import { spawnRunner } from "./runner.js";

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return response.text();
}

async function run(): Promise<void> {
  const program = buildProgram({
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    runner: spawnRunner,
    environment: readEnvironment(),
    platform: process.platform,
    uid: getuid?.() ?? 0,
    composeFile: composeFilePath(),
    entryScript: fileURLToPath(import.meta.url),
    nodeBinary: process.execPath,
    serve: async (state) => {
      const server = await runServe({ state, ...wiring });
      console.log(`Panel listening on ${state.panelUrl}`);
      await server.closed;
    },
    fetchText,
  });
  await program.parseAsync(process.argv);
}

run().catch((error: unknown) => {
  const exitCode = (error as { exitCode?: number }).exitCode;
  if (typeof exitCode === "number") process.exit(exitCode);
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
