#!/usr/bin/env node
/**
 * Minimal MCP server (stdio, one JSON per line) for the runner's opt-in real test. `echo` mode exposes
 * `wa_echo` (a regular tool); `perm` mode exposes `wa_agent_permission` (permission tool) and logs each
 * call to STUB_LOG_FILE. Permission tool decision: STUB_PERM_DECISION = allow | deny.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "echo";
const log = (entry) => {
  if (process.env.STUB_LOG_FILE) appendFileSync(process.env.STUB_LOG_FILE, `${JSON.stringify(entry)}\n`);
};

const tools =
  mode === "perm"
    ? [
        {
          name: "wa_agent_permission",
          description: "Permission prompt tool",
          inputSchema: {
            type: "object",
            properties: {
              tool_name: { type: "string" },
              input: { type: "object" },
              tool_use_id: { type: "string" },
            },
            required: ["tool_name", "input", "tool_use_id"],
          },
        },
      ]
    : [
        {
          name: "wa_echo",
          description: "Echo the given text back",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        },
        {
          name: "wa_dangerous",
          description: "A tool that needs approval before running",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        },
      ];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

startServer();
function startServer() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === "initialize") {
      reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: `stub-${mode}`, version: "0.0.0" },
      });
    } else if (msg.method === "tools/list") {
      reply(msg.id, { tools });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      log({ mode, name, args });
      if (mode === "perm") {
        const decision =
          process.env.STUB_PERM_DECISION === "deny"
            ? { behavior: "deny", message: "denied by stub" }
            : { behavior: "allow", updatedInput: args.input ?? {} };
        reply(msg.id, { content: [{ type: "text", text: JSON.stringify(decision) }] });
      } else {
        reply(msg.id, { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] });
      }
    } else if (msg.id !== undefined) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } })}\n`,
      );
    }
  });
}
