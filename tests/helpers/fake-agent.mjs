#!/usr/bin/env node
/**
 * Emulator of `agent -p` for the `SpawnAgentCliRunner` tests. Same contract as `fake-claude.mjs`, but with
 * `FAKE_AGENT_*` variables and recording of `--workspace` instead of `CLAUDE_CONFIG_DIR`.
 */
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);

function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const sessionId = flagValue("--resume") ?? "00000000-0000-4000-8000-000000000000";

function substitute(value) {
  if (typeof value === "string") return value.replaceAll("$SESSION_ID", sessionId);
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  }
  return value;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const scenario = JSON.parse(readFileSync(process.env.FAKE_AGENT_SCENARIO, "utf8"));

if (!scenario.ignoreSigint) {
  process.on("SIGINT", () => process.exit(130));
} else {
  process.on("SIGINT", () => {});
}

if (argv[0] === "create-chat") {
  if (process.env.FAKE_AGENT_RECORD)
    writeFileSync(`${process.env.FAKE_AGENT_RECORD}.create-chat`, JSON.stringify({ argv }));
  if (scenario.createChatFails) process.exit(1);
  process.stdout.write(`${scenario.createChatId ?? "11111111-2222-4333-8444-555555555555"}\n`);
  process.exit(0);
}

const stdin = await readStdin();

// Contract of `agent --resume`: with `knownChats` set, an id the agent has never seen is refused.
if (
  Array.isArray(scenario.knownChats) &&
  flagValue("--resume") &&
  !scenario.knownChats.includes(flagValue("--resume"))
) {
  process.stderr.write("Error: chat not found\n");
  process.exit(1);
}

if (process.env.FAKE_AGENT_RECORD) {
  writeFileSync(
    process.env.FAKE_AGENT_RECORD,
    JSON.stringify({
      argv,
      stdin,
      envKeys: Object.keys(process.env).sort(),
      cwd: process.cwd(),
      workspace: flagValue("--workspace") ?? null,
      mcpJson: (() => {
        try {
          return readFileSync(`${process.cwd()}/.cursor/mcp.json`, "utf8");
        } catch {
          return null;
        }
      })(),
    }),
  );
}

const workspace = flagValue("--workspace") ?? null;
if (process.env.FAKE_AGENT_SPAWN_LOG) {
  appendFileSync(
    process.env.FAKE_AGENT_SPAWN_LOG,
    `${JSON.stringify({ workspace, sessionId, resume: true, stdin })}\n`,
  );
}

const steps = scenario.byWorkspace?.[workspace ?? ""] ?? scenario.steps ?? [];

for (const step of steps) {
  if (step.sleep) await sleep(step.sleep);
  else if (step.stderr) process.stderr.write(step.stderr);
  else if (step.hang) await new Promise(() => {});
  else if (step.spawnChild) spawn(step.spawnChild, [], { detached: true, stdio: "ignore" }).unref();
  else if (step.exit !== undefined) process.exit(step.exit);
  else if (step.raw) process.stdout.write(`${step.raw}\n`);
  else if (step.emit) process.stdout.write(`${JSON.stringify(substitute(step.emit))}\n`);
}

process.exit(0);
