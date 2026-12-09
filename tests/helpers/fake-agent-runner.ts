import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentCliRunnerOptions } from "../../src/agent/runner/agent-cli-runner.js";
import type { FakeStep } from "./fake-claude-runner.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FAKE_AGENT_PATH = join(HERE, "fake-agent.mjs");

export interface FakeAgentScenario {
  ignoreSigint?: boolean;
  steps: FakeStep[];
  /** If set, `--resume` with an id outside the list fails (like the real `agent` with an unknown chat). */
  knownChats?: string[];
  createChatId?: string;
  createChatFails?: boolean;
  byWorkspace?: Record<string, FakeStep[]>;
}

export class FakeAgentProcess {
  readonly dir: string;
  readonly scenarioPath: string;
  readonly recordPath: string;
  readonly spawnLogPath: string;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "fake-agent-"));
    this.scenarioPath = join(this.dir, "scenario.json");
    this.recordPath = join(this.dir, "record.json");
    this.spawnLogPath = join(this.dir, "spawns.jsonl");
    writeFileSync(this.scenarioPath, JSON.stringify({ steps: [{ raw: "not configured" }] }));
  }

  cleanup(): void {
    if (existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
  }

  setScenario(scenario: FakeAgentScenario): void {
    writeFileSync(this.scenarioPath, JSON.stringify(scenario));
  }

  get env(): Record<string, string> {
    return {
      FAKE_AGENT_SCENARIO: this.scenarioPath,
      FAKE_AGENT_RECORD: this.recordPath,
      FAKE_AGENT_SPAWN_LOG: this.spawnLogPath,
    };
  }

  runnerOptions(workspace: string): Pick<
    AgentCliRunnerOptions,
    "command" | "commandPrefixArgs" | "workDir"
  > & {
    env: Record<string, string>;
  } {
    return {
      command: process.execPath,
      commandPrefixArgs: [FAKE_AGENT_PATH],
      workDir: workspace,
      env: { ...this.env },
    };
  }

  record(): { argv: string[]; stdin: string; workspace: string | null; mcpJson: string | null } {
    return JSON.parse(readFileSync(this.recordPath, "utf8"));
  }

  /** Argv of `agent create-chat`, or `null` if it was not called. */
  createChatRecord(): { argv: string[] } | null {
    const path = `${this.recordPath}.create-chat`;
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  }

  spawnCount(): number {
    if (!existsSync(this.spawnLogPath)) return 0;
    return readFileSync(this.spawnLogPath, "utf8").trim().split("\n").filter(Boolean).length;
  }
}
