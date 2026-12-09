/**
 * MCP/RPC tools `wa_cursor_sessions_*`.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor, ModuleRpcContext } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { CURSOR_SESSION_ID_PATTERN } from "./inbox.js";
import type { CursorSessionsService } from "./service.js";

let bound: CursorSessionsService | null = null;

export function bindCursorSessions(service: CursorSessionsService | null): void {
  bound = service;
}

function requireService(): CursorSessionsService {
  if (!bound) throw new WaError("UNSUPPORTED", "Cursor session control is not wired on this daemon");
  return bound;
}

const cursorId = z.string().regex(CURSOR_SESSION_ID_PATTERN, "invalid Cursor session id");

const listInput = z.strictObject({
  query: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  /** Only Cursor chats exist here; `all` is accepted for callers that list every harness. */
  source: z.enum(["cursor", "all"]).optional(),
});
const statusInput = z.strictObject({ sessionId: cursorId });
const createInput = z.strictObject({
  workspace: z.string().min(1).max(1000),
  prompt: z.string().min(1).max(20_000),
  name: z.string().min(1).max(200).optional(),
});
const launchInput = z.strictObject({
  sessionId: cursorId,
  prompt: z.string().min(1).max(20_000),
  workspace: z.string().min(1).max(1000).optional(),
  force: z.boolean().optional(),
  headless: z.boolean().optional(),
});
const inboxSendInput = z.strictObject({
  sessionId: cursorId,
  text: z.string().min(1).max(20_000),
  wake: z.boolean().optional(),
});
const bridgeSendInput = z.strictObject({
  threadId: cursorId,
  text: z.string().min(1).max(20_000),
  force: z.boolean().optional(),
});

function publicSummary(s: {
  sessionId: string;
  projectSlug: string;
  workspace: string | null;
  title: string | null;
  mtimeMs: number;
  sizeBytes: number;
  preview: string | null;
  pendingInbox?: number;
}) {
  return {
    sessionId: s.sessionId,
    source: "cursor" as const,
    title: s.title,
    projectSlug: s.projectSlug,
    workspace: s.workspace,
    mtimeMs: s.mtimeMs,
    sizeBytes: s.sizeBytes,
    preview: s.preview,
    ...(s.pendingInbox === undefined ? {} : { pendingInbox: s.pendingInbox }),
  };
}

export const cursorSessionsModule: AssistantModuleDescriptor = {
  name: "cursor-sessions",
  rpcRoutes: {
    cursorSessionsList: {
      schema: listInput,
      actors: ["assistant", "cli"],
      call: async (input) => {
        const parsed = listInput.parse(input);
        const { source: _source, ...filters } = parsed;
        const items = await requireService().list(filters);
        return { items: items.map(publicSummary) };
      },
    },
    cursorSessionsStatus: {
      schema: statusInput,
      actors: ["assistant", "cli"],
      call: async (input) => {
        const parsed = statusInput.parse(input);
        return publicSummary(await requireService().status(parsed.sessionId));
      },
    },
    cursorSessionsCreate: {
      schema: createInput,
      actors: ["assistant", "cli"],
      call: async (input, _ctx: ModuleRpcContext) => requireService().create(createInput.parse(input)),
    },
    cursorSessionsLaunch: {
      schema: launchInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().launch(launchInput.parse(input)),
    },
    cursorSessionsInboxSend: {
      schema: inboxSendInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().inboxSend(inboxSendInput.parse(input)),
    },
    cursorSessionsInboxList: {
      schema: statusInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().inboxList(statusInput.parse(input).sessionId),
    },
    cursorBridgeStatus: {
      schema: z.strictObject({}),
      actors: ["assistant", "cli"],
      call: async () => requireService().bridgeStatus(),
    },
    cursorBridgeListThreads: {
      schema: z.strictObject({}),
      actors: ["assistant", "cli"],
      call: async () => requireService().bridgeListThreads(),
    },
    cursorBridgeSend: {
      schema: bridgeSendInput,
      actors: ["assistant", "cli"],
      call: async (input) => requireService().bridgeSend(bridgeSendInput.parse(input)),
    },
  },
  mcpTools: [
    {
      name: "wa_cursor_sessions_list",
      title: "List Cursor chats",
      description:
        "List Cursor Agent chats ONLY (not Claude Code). Returns id, title, source, workspace, preview. Never use this for Claude Code sessions — those are wa_sessions_*.",
      rpcMethod: "cursorSessionsList",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: listInput,
    },
    {
      name: "wa_cursor_sessions_status",
      title: "Status of one Cursor chat",
      description: "Read-only status of one Cursor chat by id (includes pending cursor-inbox count).",
      rpcMethod: "cursorSessionsStatus",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: statusInput,
    },
    {
      name: "wa_cursor_sessions_create",
      title: "Create and launch a Cursor chat",
      description:
        "Create a new Cursor Agent chat (`agent create-chat`) in a workspace and launch a headless turn with the prompt. Use when the owner wants a new Cursor session to do Mac work.",
      rpcMethod: "cursorSessionsCreate",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: createInput,
    },
    {
      name: "wa_cursor_sessions_launch",
      title: "Launch a task on a Cursor chat",
      description:
        "Wake an existing Cursor chat with a prompt. If the chat is open on screen it goes through the Desktop Bridge; if the bridge says it is closed it runs a headless `agent -p --resume` turn; if the bridge is off (cannot tell) it only leaves the note in the box and returns a `warning` — pass headless=true ONLY when the owner explicitly asked to run it without a window. Pending cursor-inbox notes ride along. Pass workspace if the catalog does not resolve it.",
      rpcMethod: "cursorSessionsLaunch",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: launchInput,
    },
    {
      name: "wa_cursor_sessions_inbox_send",
      title: "Leave a note in a Cursor chat box",
      description:
        "Put a note in the Cursor session box (not Claude). Optional wake=true rings the open chat through the Desktop Bridge, or runs a headless turn only when the bridge confirms the chat is closed; with the bridge off it only leaves the note and returns a `warning`. Use this to talk to a Cursor chat from WhatsApp when the Claude inbox does not apply.",
      rpcMethod: "cursorSessionsInboxSend",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: inboxSendInput,
    },
    {
      name: "wa_cursor_sessions_inbox_list",
      title: "List pending Cursor inbox notes",
      description: "List pending notes in the Cursor session box (read-only).",
      rpcMethod: "cursorSessionsInboxList",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: statusInput,
    },
    {
      name: "wa_cursor_bridge_status",
      title: "Cursor Desktop Bridge status",
      description:
        "Whether Cursor Desktop Bridge (UI wake / sendMessage into the open Glass chat) is available on this Mac. Usually off until Beta «Allow CLI to access desktop agents» and Statsig gate desktop_bridge.",
      rpcMethod: "cursorBridgeStatus",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.strictObject({}),
    },
    {
      name: "wa_cursor_bridge_list_threads",
      title: "List Desktop Bridge UI threads",
      description:
        "List threads visible to Cursor Desktop Bridge (live UI). Fails clearly if the bridge is off.",
      rpcMethod: "cursorBridgeListThreads",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.strictObject({}),
    },
    {
      name: "wa_cursor_bridge_send",
      title: "Send into a live Cursor UI chat",
      description:
        "Send a message into the live Cursor Glass chat via Desktop Bridge (true UI wake). Prefer this when bridge status is available; otherwise use wa_cursor_sessions_inbox_send with wake or wa_cursor_sessions_launch.",
      rpcMethod: "cursorBridgeSend",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: bridgeSendInput,
    },
  ],
  cliCommands: [],
};
