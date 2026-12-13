/** Shared setup of the web channel tests: a real SQLite store in a temporary directory and a fake clock. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEventBody, ChatStreamLine } from "@wa-agent/contracts";
import { afterEach } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/index.js";
import { FakeClock } from "../helpers/fake-clock.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

/** A store on a file in a new temporary directory (the real encrypted-driver path), closed after the test. */
export function openStore(clock: FakeClock = new FakeClock(), dir?: string): SqliteAgentStore {
  const folder = dir ?? mkdtempSync(join(tmpdir(), "wa-web-channel-"));
  if (dir === undefined) cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const store = new SqliteAgentStore({ path: join(folder, "agent.sqlite"), clock });
  cleanups.push(() => store.close());
  return store;
}

export function tempDir(): string {
  const folder = mkdtempSync(join(tmpdir(), "wa-web-channel-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export const STARTED: ChatEventBody = { type: "turn.started", turnId: "t1" };

/** Collects the lines a subscriber receives. */
export function collector(): { lines: ChatStreamLine[]; push: (line: ChatStreamLine) => void } {
  const lines: ChatStreamLine[] = [];
  return { lines, push: (line) => lines.push(line) };
}
