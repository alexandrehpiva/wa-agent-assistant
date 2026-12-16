/**
 * The readable name of a tool call, for a channel that shows what the assistant is doing while it works (AC-C-26). The
 * label says the kind of step in the owner's language and nothing else: never the arguments, a path, a name or a result.
 *
 * The mapping is structural. It reads the tool's NAME (an identifier, not text a person wrote) and sorts it into a family
 * by its prefix; the words of each family live in the catalog. A tool with no family gets the generic label, so a new tool
 * never shows an empty or a raw name.
 */
import { PANEL_TOOLS, PanelToolKind } from "@wa-agent/contracts";
import { t } from "../../i18n/index.js";
import { CCA_TOOL_PREFIX } from "../runner/launch-profile.js";

/** The families of steps a label can name. */
export const ToolFamily = {
  PanelRead: "panelRead",
  PanelWrite: "panelWrite",
  SendMessage: "sendMessage",
  ReadChats: "readChats",
  Sessions: "sessions",
  Memory: "memory",
  Topics: "topics",
  Watches: "watches",
  Routines: "routines",
  ProtectedAction: "protectedAction",
  Audio: "audio",
  SendFile: "sendFile",
  WebSearch: "webSearch",
  ReadFiles: "readFiles",
  WriteFiles: "writeFiles",
  Command: "command",
  Accounts: "accounts",
  Generic: "generic",
} as const;
export type ToolFamily = (typeof ToolFamily)[keyof typeof ToolFamily];

/** The words of each family, as the catalog has them in the language in use. */
const LABELS: Readonly<Record<ToolFamily, () => string>> = {
  sendFile: () => t("agentRuntime.webTurn.tool.sendFile"),
  panelRead: () => t("agentRuntime.webTurn.tool.panelRead"),
  panelWrite: () => t("agentRuntime.webTurn.tool.panelWrite"),
  sendMessage: () => t("agentRuntime.webTurn.tool.sendMessage"),
  readChats: () => t("agentRuntime.webTurn.tool.readChats"),
  sessions: () => t("agentRuntime.webTurn.tool.sessions"),
  memory: () => t("agentRuntime.webTurn.tool.memory"),
  topics: () => t("agentRuntime.webTurn.tool.topics"),
  watches: () => t("agentRuntime.webTurn.tool.watches"),
  routines: () => t("agentRuntime.webTurn.tool.routines"),
  protectedAction: () => t("agentRuntime.webTurn.tool.protectedAction"),
  audio: () => t("agentRuntime.webTurn.tool.audio"),
  webSearch: () => t("agentRuntime.webTurn.tool.webSearch"),
  readFiles: () => t("agentRuntime.webTurn.tool.readFiles"),
  writeFiles: () => t("agentRuntime.webTurn.tool.writeFiles"),
  command: () => t("agentRuntime.webTurn.tool.command"),
  accounts: () => t("agentRuntime.webTurn.tool.accounts"),
  generic: () => t("agentRuntime.webTurn.tool.generic"),
};

const WA_SERVER_PREFIX = "mcp__wa__";
/** The permission tool: the approval card says it, so the step is not shown as a tool of its own. */
const PERMISSION_SERVER_PREFIX = "mcp__wa-perm__";

const PANEL_READ_TOOLS: ReadonlySet<string> = new Set(
  PANEL_TOOLS.filter((tool) => tool.kind === PanelToolKind.Read).map((tool) => tool.mcp),
);

const BUILT_IN_FAMILY: Readonly<Record<string, ToolFamily>> = {
  WebSearch: ToolFamily.WebSearch,
  WebFetch: ToolFamily.WebSearch,
  Read: ToolFamily.ReadFiles,
  Glob: ToolFamily.ReadFiles,
  Grep: ToolFamily.ReadFiles,
  Write: ToolFamily.WriteFiles,
  Edit: ToolFamily.WriteFiles,
  NotebookEdit: ToolFamily.WriteFiles,
  Bash: ToolFamily.Command,
};

/** Prefix of the bare `wa_*` name -> family. The first match wins, so the specific prefixes come before the general. */
const WA_PREFIX_FAMILY: readonly (readonly [prefix: string, family: ToolFamily])[] = [
  ["wa_send_", ToolFamily.SendMessage],
  ["wa_forward_message", ToolFamily.SendMessage],
  ["wa_edit_message", ToolFamily.SendMessage],
  ["wa_delete_message", ToolFamily.SendMessage],
  ["wa_delete_owner_message", ToolFamily.ProtectedAction],
  ["wa_react", ToolFamily.SendMessage],
  ["wa_create_draft", ToolFamily.SendMessage],
  ["wa_confirm_draft", ToolFamily.SendMessage],
  ["wa_sessions_", ToolFamily.Sessions],
  ["wa_cursor_", ToolFamily.Sessions],
  ["wa_claude_session_", ToolFamily.Sessions],
  ["wa_memory_", ToolFamily.Memory],
  ["wa_topics_", ToolFamily.Topics],
  ["wa_watch_", ToolFamily.Watches],
  ["wa_routines_", ToolFamily.Routines],
  ["wa_unlock_", ToolFamily.ProtectedAction],
  ["wa_totp_", ToolFamily.ProtectedAction],
  ["wa_daemon_restart", ToolFamily.ProtectedAction],
  ["wa_editor_quit_", ToolFamily.ProtectedAction],
  ["wa_speak", ToolFamily.Audio],
  ["wa_chat_send_file", ToolFamily.SendFile],
  ["wa_chat_get_message", ToolFamily.ReadChats],
  ["wa_chat_quote_chain", ToolFamily.ReadChats],
  ["wa_transcribe_audio", ToolFamily.Audio],
  ["wa_list_", ToolFamily.ReadChats],
  ["wa_get_", ToolFamily.ReadChats],
  ["wa_search_", ToolFamily.ReadChats],
  ["wa_read_message", ToolFamily.ReadChats],
  ["wa_wait_for_messages", ToolFamily.ReadChats],
  ["wa_status", ToolFamily.ReadChats],
  ["wa_agent_status", ToolFamily.ReadChats],
];

/** The family of a tool by its full name (`mcp__wa__wa_send_text`, `WebSearch`, ...). */
export function toolFamilyOf(toolName: string): ToolFamily {
  const builtIn = BUILT_IN_FAMILY[toolName];
  if (builtIn !== undefined) return builtIn;
  if (toolName.startsWith(CCA_TOOL_PREFIX)) return ToolFamily.Accounts;
  if (!toolName.startsWith(WA_SERVER_PREFIX)) return ToolFamily.Generic;
  const bare = toolName.slice(WA_SERVER_PREFIX.length);
  if (bare.startsWith("wa_panel_")) {
    return PANEL_READ_TOOLS.has(bare) ? ToolFamily.PanelRead : ToolFamily.PanelWrite;
  }
  return WA_PREFIX_FAMILY.find(([prefix]) => bare.startsWith(prefix))?.[1] ?? ToolFamily.Generic;
}

/** Is this a step the owner should see as a tool? The permission tool is not: the approval card stands for it. */
export function isVisibleTool(toolName: string): boolean {
  return !toolName.startsWith(PERMISSION_SERVER_PREFIX);
}

/** The readable label of a tool, in the language in use. */
export function toolLabelOf(toolName: string): string {
  return LABELS[toolFamilyOf(toolName)]();
}
