/**
 * Creates and launches Cursor Agent chats through the `agent` CLI.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { processEnv } from "../core/env.js";
import { assertCursorSessionId } from "./inbox.js";

export interface AgentCliPorts {
  spawn: typeof spawn;
  resolveCommand: () => string;
}

export function buildLaunchArgv(input: {
  sessionId: string;
  workspace: string;
  prompt: string;
  force: boolean;
  model?: string | null;
}): string[] {
  const argv = [
    "-p",
    "--output-format",
    "stream-json",
    "--trust",
    "--workspace",
    input.workspace,
    "--resume",
    assertCursorSessionId(input.sessionId),
  ];
  if (input.force) argv.push("--force");
  if (input.model) argv.push("--model", input.model);
  argv.push(input.prompt);
  return argv;
}

export async function createChatId(ports: AgentCliPorts, timeoutMs = 30_000): Promise<string> {
  const command = ports.resolveCommand();
  const child = ports.spawn(command, ["create-chat"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: processEnv(),
  });
  const out = await collectProcess(child, timeoutMs);
  const id = out.stdout
    .trim()
    .split(/\s+/)
    .find((tok) => /^[0-9a-f-]{36}$/i.test(tok));
  if (!id)
    throw new Error(`agent create-chat returned no chat id (exit ${out.code}): ${out.stderr.slice(0, 200)}`);
  return id.toLowerCase();
}

export interface LaunchedCursorProcess {
  pid: number;
  child: ChildProcess;
}

/**
 * Resolves only after the `spawn` event (the process is up); `ENOENT` and the like become a rejection, never an
 * unhandled `error` event that would take the daemon down. Output is discarded (`stdio: "ignore"`): pipes that are
 * never read would block the child once the buffer fills, and the chat transcript already keeps the agent's reply.
 */
export function launchCursorSession(
  ports: AgentCliPorts,
  input: {
    sessionId: string;
    workspace: string;
    prompt: string;
    force: boolean;
    model?: string | null;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<LaunchedCursorProcess> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = ports.spawn(ports.resolveCommand(), buildLaunchArgv(input), {
        cwd: input.cwd ?? input.workspace,
        env: input.env ?? processEnv(),
        stdio: "ignore",
        detached: true,
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    child.on("error", (err) => reject(err));
    child.once("spawn", () => {
      if (child.pid === undefined) {
        reject(new Error("agent spawn produced no pid"));
        return;
      }
      child.unref();
      resolve({ pid: child.pid, child });
    });
  });
}

async function collectProcess(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  if (child.stdout) {
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      stdout += `${line}\n`;
    });
  }
  if (child.stderr) {
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      stderr += `${line}\n`;
    });
  }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("agent create-chat timed out"));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export const realAgentCliPorts = (command: string): AgentCliPorts => ({
  spawn,
  resolveCommand: () => command,
});
