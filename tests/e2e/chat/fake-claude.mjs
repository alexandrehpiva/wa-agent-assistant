/**
 * A stand-in for the `claude` executable, for the end-to-end tests of the panel chat. The assistant starts it exactly as
 * it starts the real one (`-p --output-format stream-json ...`, the prompt on stdin), and it answers with the same
 * stream: `system/init`, partial messages when `--include-partial-messages` is on, assistant messages with tool calls,
 * tool results and a final `result`. Nothing here reaches the network or the real model.
 *
 * The script is copied next to a `scenario.json` and writes `spawns.jsonl` there (one line per start, without the prompt
 * text of other channels' blocks interpreted: the test reads what it needs). The scenario picks the first rule whose
 * `match` is contained in the text of the owner's request blocks; `default` applies when none matches.
 *
 *   { "rules": [ { "match": "weather", "steps": [ ... ] } ], "default": [ ... ] }
 *
 * Steps (JSON objects with one key):
 * - `say`: `{ text, chunks?, chunkMs? }`  a message of text, written in `chunks` pieces (partial messages), then whole.
 * - `tool`: `{ name, input?, output?, ms? }`  a tool call that finishes with `output` after `ms`.
 * - `approve`: `{ name, input }`  a tool call the owner must approve: the permission tool of the daemon is asked, as the
 *   real `wa-perm` server does, and the tool result follows the decision. The decision is kept for `{{approval}}`.
 * - `rpc`: `{ method, input }`  a call to the daemon as the run (actor `assistant`, run token), e.g. `unlockRequest`.
 * - `sleep`: ms.
 * - `hang`: true  waits until the process is stopped (Stop, restart).
 * - `fail`: `{ text }`  ends the run with an error result.
 * `scenario.contextTokens` (number) makes the stream report that many tokens in the last assistant message and a
 * window of `scenario.contextWindow` (default 200000) in the result, as the real stream does, so the assistant can
 * read how full the context is.
 * `{{approval}}`, `{{session}}` and `{{prompt}}` are replaced in every string.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sessionId = flag("--resume") ?? flag("--session-id") ?? "00000000-0000-4000-8000-000000000000";
const partial = argv.includes("--include-partial-messages");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (object) => process.stdout.write(`${JSON.stringify({ ...object, session_id: sessionId })}\n`);

process.on("SIGINT", () => process.exit(130));

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk.toString("utf8");

const ownerText = [...prompt.matchAll(/<owner_request[^>]*>\n([\s\S]*?)\n<\/owner_request>/g)]
  .map((m) => m[1])
  .join("\n");
const mcpPath = flag("--mcp-config");
const mcp = mcpPath ? JSON.parse(readFileSync(mcpPath, "utf8")) : { mcpServers: {} };
const waEnv = mcp.mcpServers?.wa?.env ?? {};
const permEnv = mcp.mcpServers?.["wa-perm"]?.env ?? {};
const runToken = waEnv.WA_RUN_TOKEN ?? permEnv.WA_RUN_TOKEN ?? "";
const stateDir = waEnv.WA_AGENT_HOME ?? permEnv.WA_AGENT_HOME ?? "";

const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
// A rule matches the owner's request blocks (`match`) or, for a turn that has none (the summarizing turn of a
// rotation), a piece of the whole prompt (`promptMatch`).
const rule = (scenario.rules ?? []).find((r) =>
  r.promptMatch === undefined
    ? r.match !== undefined && ownerText.includes(r.match)
    : prompt.includes(r.promptMatch),
);
const steps = rule ? rule.steps : (scenario.default ?? [{ say: { text: "ok" } }]);

appendFileSync(
  join(here, "spawns.jsonl"),
  `${JSON.stringify({
    sessionId,
    resume: argv.includes("--resume"),
    partial,
    system: flag("--append-system-prompt") ?? "",
    prompt,
    ownerText,
    at: Date.now(),
  })}\n`,
);

const vars = { approval: "none", session: sessionId, prompt: ownerText };
const fill = (value) =>
  typeof value === "string"
    ? value.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? "")
    : Array.isArray(value)
      ? value.map(fill)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]))
        : value;

/** A call to the daemon over its socket, as the MCP child of the real run makes it. */
function daemonCall(method, input) {
  const body = JSON.stringify({ input });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(stateDir, "daemon.sock"),
        path: `/rpc/${method}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-wa-actor": "assistant",
          "x-wa-run-token": runToken,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(text));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

emit({
  type: "system",
  subtype: "init",
  tools: [],
  mcp_servers: [
    { name: "wa", status: "connected" },
    { name: "wa-perm", status: "connected" },
  ],
  model: "claude-sonnet-5-5",
  permissionMode: "default",
});

const usageOf = () =>
  scenario.contextTokens === undefined
    ? {}
    : { model: "claude-sonnet-5-5", usage: { input_tokens: scenario.contextTokens, output_tokens: 0 } };

let messages = 0;
let toolSeq = 0;
let finalText = "";

async function say({ text, chunks = 4, chunkMs = 40 }) {
  const full = fill(text);
  finalText = full;
  messages += 1;
  if (partial) {
    emit({
      type: "stream_event",
      event: { type: "message_start", message: { id: `msg_${messages}`, role: "assistant", content: [] } },
    });
    emit({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    });
    const size = Math.max(1, Math.ceil(full.length / chunks));
    for (let at = 0; at < full.length; at += size) {
      await sleep(chunkMs);
      emit({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: full.slice(at, at + size) },
        },
      });
    }
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
  }
  emit({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: full }], ...usageOf() },
  });
}

function toolUse(name, input) {
  toolSeq += 1;
  const id = `toolu_${sessionId.slice(0, 8)}_${Date.now()}_${toolSeq}`;
  emit({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  });
  return id;
}

function toolResult(id, text, isError = false) {
  emit({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text }] },
      ],
    },
  });
}

for (const raw of steps) {
  const [kind, spec] = Object.entries(raw)[0];
  if (kind === "say") await say(spec);
  else if (kind === "sleep") await sleep(spec);
  else if (kind === "hang") await new Promise(() => setInterval(() => {}, 1 << 30));
  else if (kind === "tool") {
    const id = toolUse(spec.name, fill(spec.input ?? {}));
    await sleep(spec.ms ?? 30);
    toolResult(id, fill(spec.output ?? "ok"));
  } else if (kind === "approve") {
    const input = fill(spec.input ?? {});
    const id = toolUse(spec.name, input);
    // The model's call is held by the permission tool, which is itself a tool call of the stream.
    const permissionId = toolUse("mcp__wa-perm__wa_agent_permission", {
      tool_name: spec.name,
      input,
      tool_use_id: id,
    });
    const answer = await daemonCall("agentRequestPermission", {
      tool_name: spec.name,
      input,
      tool_use_id: id,
    });
    const decision = answer?.data?.behavior ?? "deny";
    vars.approval = decision === "allow" ? "allowed" : "denied";
    toolResult(permissionId, JSON.stringify(answer?.data ?? {}));
    toolResult(id, decision === "allow" ? "sent" : "denied by the owner", decision !== "allow");
  } else if (kind === "rpc") {
    const answer = await daemonCall(spec.method, fill(spec.input ?? {}));
    vars.rpc = JSON.stringify(answer);
  } else if (kind === "fail") {
    emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      result: fill(spec.text ?? "failed"),
      total_cost_usd: 0,
      permission_denials: [],
    });
    process.exit(1);
  }
}

// Cost accumulates per session, like the real one, so a resumed turn reports the growing total.
const costsPath = join(here, "costs.json");
const costs = existsSync(costsPath) ? JSON.parse(readFileSync(costsPath, "utf8")) : {};
costs[sessionId] = (costs[sessionId] ?? 0) + 0.01;
writeFileSync(costsPath, JSON.stringify(costs));

emit({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: Math.max(1, messages),
  result: finalText,
  total_cost_usd: costs[sessionId],
  permission_denials: [],
  terminal_reason: "completed",
  stop_reason: "end_turn",
  ...(scenario.contextTokens === undefined
    ? {}
    : { modelUsage: { "claude-sonnet-5-5": { contextWindow: scenario.contextWindow ?? 200000 } } }),
});
process.exit(0);
