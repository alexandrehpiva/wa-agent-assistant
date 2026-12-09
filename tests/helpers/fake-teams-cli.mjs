#!/usr/bin/env node
/**
 * A fake `teams` (a real program, used as a child process in the Teams source tests). Reads the scenario from
 * `<TEAMS_AGENT_HOME>/scenario.json`, records every call in `<TEAMS_AGENT_HOME>/calls.jsonl` (arguments and NAMES of the
 * environment variables received) and runs the scenario's steps for the requested command (`events`, `chats`,
 * `messages`, `send`). On `send`, reads the whole standard input BEFORE recording the call and stores the received
 * text in `stdin`.
 *
 * Scenario: { runs: { [command]: Run[] } } where each Run is { steps, stepsWithCursor? }. Call number N of the command
 * uses `runs[command][min(N, length - 1)]`; with `--cursor` and `stepsWithCursor` present, it uses those steps.
 * Steps: { stdout } raw text | { line } object as NDJSON | { bigLine: bytes } | { stderr } | { sleep: ms } |
 *         { hang: true } lives until the signal | { ignoreSigterm: true } | { pageOf: Item[][] } JSON page by `--cursor pN` |
 *         { exit: code }. End of steps without `exit` = code 0.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.TEAMS_AGENT_HOME;
if (!home) {
  process.stderr.write("fake teams: TEAMS_AGENT_HOME is required\n");
  process.exit(64);
}
const argv = process.argv.slice(2);
const command = argv[0] ?? "";
const callsFile = join(home, "calls.jsonl");

function optionValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

const previousCalls = existsSync(callsFile)
  ? readFileSync(callsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const callNumber = previousCalls.filter((c) => c.command === command).length;
const cursor = optionValue("--cursor");
let stdin = null;
if (command === "send") {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  stdin = Buffer.concat(chunks).toString("utf8");
}
appendFileSync(
  callsFile,
  `${JSON.stringify({ pid: process.pid, command, args: argv, envNames: Object.keys(process.env).sort(), cursor, stdin })}\n`,
);

const scenario = JSON.parse(readFileSync(join(home, "scenario.json"), "utf8"));
const runs = scenario.runs?.[command] ?? [];
const run = runs[Math.min(callNumber, runs.length - 1)] ?? { steps: [] };
const steps = cursor !== null && run.stepsWithCursor ? run.stepsWithCursor : (run.steps ?? []);

const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const step of steps) {
  if ("stdout" in step) await write(process.stdout, step.stdout);
  else if ("line" in step) await write(process.stdout, `${JSON.stringify(step.line)}\n`);
  else if ("bigLine" in step) await write(process.stdout, `${"x".repeat(step.bigLine)}\n`);
  else if ("stderr" in step) await write(process.stderr, step.stderr);
  else if ("sleep" in step) await sleep(step.sleep);
  else if ("ignoreSigterm" in step) process.on("SIGTERM", () => undefined);
  else if ("hang" in step) await new Promise(() => setInterval(() => undefined, 1000));
  else if ("pageOf" in step) {
    const index = cursor?.startsWith("p") ? Number(cursor.slice(1)) : 0;
    const items = step.pageOf[index] ?? [];
    const nextCursor = index + 1 < step.pageOf.length ? `p${index + 1}` : null;
    await write(process.stdout, `${JSON.stringify({ items, nextCursor })}\n`);
  } else if ("exit" in step) process.exit(step.exit);
}
process.exit(0);
