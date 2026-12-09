/**
 * MCP/RPC tools `wa_claude_session_*`.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { ClaudeContinuityService } from "./service.js";

let bound: ClaudeContinuityService | null = null;

export function bindClaudeContinuity(service: ClaudeContinuityService | null): void {
  bound = service;
}

function requireService(): ClaudeContinuityService {
  if (!bound) throw new WaError("UNSUPPORTED", "claude-session continuity is not wired on this daemon");
  return bound;
}

const sessionInput = z.strictObject({ sessionId: z.string().min(1).max(64) });
const appendInput = z.strictObject({
  sessionId: z.string().min(1).max(64),
  stamp: z.string().min(3).max(80),
  user: z.string().min(1).max(40_000),
  assistant: z.string().min(1).max(40_000),
});

export const claudeContinuityModule: AssistantModuleDescriptor = {
  name: "claude-continuity",
  rpcRoutes: {
    claudeSessionLeaf: {
      schema: sessionInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().leaf(sessionInput.parse(input).sessionId),
    },
    claudeSessionCheck: {
      schema: sessionInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().check(sessionInput.parse(input).sessionId),
    },
    claudeSessionAppend: {
      schema: appendInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().append(appendInput.parse(input)),
    },
  },
  mcpTools: [
    {
      name: "wa_claude_session_leaf",
      title: "Read Claude Code session resume cursor",
      description:
        "Runs `claude-session leaf` on the Claude Code JSONL. Returns leafUuid and stamp for a later append. Does not return conversation text. Skill claude-code-session.",
      rpcMethod: "claudeSessionLeaf",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: sessionInput,
    },
    {
      name: "wa_claude_session_check",
      title: "Check Claude Code session parentUuid chain",
      description: "Runs `claude-session check`. Read-only integrity of the resume chain.",
      rpcMethod: "claudeSessionCheck",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: sessionInput,
    },
    {
      name: "wa_claude_session_append",
      title: "Append one turn to a Claude Code session JSONL",
      description:
        "Appends one user+assistant turn via `claude-session append` after gates: no lsof holders, no live Claude client on that session, backup first. If a client is live, quit VS Code (wa_editor_quit_vscode) or close the tab first. Never invent work that did not happen.",
      rpcMethod: "claudeSessionAppend",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: appendInput,
    },
  ],
  cliCommands: [],
};
