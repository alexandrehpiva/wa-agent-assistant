#!/usr/bin/env node
/**
 * Emulator of `claude -p` for the runner tests. Reads the prompt from stdin, records what it received and replays a
 * script of stream-json events. Never talks to the network or to the real Claude.
 *
 * Environment variables (they come from the profile's `extraEnv`, since the runner filters the rest):
 * - FAKE_CLAUDE_SCENARIO: path of a JSON `{ ignoreSigint?: boolean, steps: Step[] }`.
 * - FAKE_CLAUDE_RECORD: path of the JSON to write `{ argv, stdin, envKeys, cwd, mcpConfig, configDir }` to.
 * - FAKE_CLAUDE_SPAWN_LOG: path of a JSONL where each process appends `{ configDir, sessionId, resume, stdin }`.
 *
 * `byConfigDir` in the script (`{ "<folder>": Step[] }`) gives each account (`CLAUDE_CONFIG_DIR`) its own steps;
 * an account with no entry (or `~/.claude`, without the variable) uses `steps`.
 *
 * Steps: `{emit: object}` (one JSON line), `{raw: "text"}` (raw line, for a malformed line),
 * `{sleep: ms}`, `{spawnChild: path}` (spawns a grandchild and writes its pid to the file), `{stderr: "text"}`,
 * `{hang: true}` (waits without emitting; SIGINT ends with 130 unless `ignoreSigint`), `{exit: code}`.
 * In strings, `$SESSION_ID` becomes the id from `--session-id`/`--resume`.
 */
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);

function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const sessionId =
  flagValue("--resume") ?? flagValue("--session-id") ?? "00000000-0000-4000-8000-000000000000";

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

const scenario = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, "utf8"));

if (!scenario.ignoreSigint) {
  process.on("SIGINT", () => process.exit(130));
} else {
  process.on("SIGINT", () => {});
}

const stdin = await readStdin();

if (process.env.FAKE_CLAUDE_RECORD) {
  const mcpPath = flagValue("--mcp-config");
  let mcpConfig = null;
  try {
    mcpConfig = mcpPath ? JSON.parse(readFileSync(mcpPath, "utf8")) : null;
  } catch {
    mcpConfig = null;
  }
  writeFileSync(
    process.env.FAKE_CLAUDE_RECORD,
    JSON.stringify({
      argv,
      stdin,
      envKeys: Object.keys(process.env).sort(),
      cwd: process.cwd(),
      mcpConfig,
      configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    }),
  );
}

const configDir = process.env.CLAUDE_CONFIG_DIR ?? null;
if (process.env.FAKE_CLAUDE_SPAWN_LOG) {
  appendFileSync(
    process.env.FAKE_CLAUDE_SPAWN_LOG,
    `${JSON.stringify({ configDir, sessionId, resume: argv.includes("--resume"), stdin })}\n`,
  );
}

const steps = (configDir !== null && scenario.byConfigDir?.[configDir]) || scenario.steps || [];

for (const step of steps) {
  if (step.sleep !== undefined) await sleep(step.sleep);
  else if (step.emit !== undefined) process.stdout.write(`${JSON.stringify(substitute(step.emit))}\n`);
  else if (step.raw !== undefined) process.stdout.write(`${substitute(step.raw)}\n`);
  else if (step.stderr !== undefined) process.stderr.write(substitute(step.stderr));
  else if (step.spawnChild) {
    // Grandchild in the same process group (like Bash or the MCP server that `claude` spawns): records the pid.
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(step.spawnChild, String(grandchild.pid));
  } else if (step.gatewayCall) {
    // Like `claude` with a gateway: POST to $ANTHROPIC_BASE_URL/v1/messages with the token from the environment. Writes
    // the status and body received to `step.gatewayCall.log` (the test checks the whole path through the relay).
    const base = process.env.ANTHROPIC_BASE_URL ?? "";
    let record;
    try {
      const response = await fetch(`${base}/v1/messages?beta=true`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN ?? ""}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: argv[argv.indexOf("--model") + 1],
          max_tokens: 16,
          // Like `claude`: the persona from `--append-system-prompt` goes into the request's `system`.
          ...(argv.includes("--append-system-prompt")
            ? { system: [{ type: "text", text: argv[argv.indexOf("--append-system-prompt") + 1] }] }
            : {}),
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      record = { status: response.status, body: await response.text() };
    } catch (error) {
      record = { status: 0, body: String(error) };
    }
    writeFileSync(step.gatewayCall.log, JSON.stringify(record));
  } else if (step.hang) await new Promise(() => setInterval(() => {}, 1 << 30));
  else if (step.exit !== undefined) process.exit(step.exit);
}
process.exit(0);
