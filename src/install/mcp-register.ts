/**
 * Idempotent registration of the `wa` MCP server in Claude Code (`user` scope) through the `ClaudeCliPort`.
 * Same command already registered: does nothing. Different registration: removes and adds it again.
 */
import { type ClaudeCliPort, MCP_SERVER_NAME, type McpRegistration } from "./ports.js";

export type McpRegisterResult = "added" | "replaced" | "unchanged";

export function desiredMcpRegistration(
  nodePath: string,
  mcpEntry: string,
  customHome?: string,
): McpRegistration {
  return {
    command: nodePath,
    args: [mcpEntry],
    env: customHome ? { WA_AGENT_HOME: customHome } : {},
  };
}

export function sameRegistration(a: McpRegistration, b: McpRegistration): boolean {
  const envKeys = (r: McpRegistration) => Object.keys(r.env).sort();
  return (
    a.command === b.command &&
    a.args.length === b.args.length &&
    a.args.every((arg, i) => arg === b.args[i]) &&
    JSON.stringify(envKeys(a)) === JSON.stringify(envKeys(b)) &&
    envKeys(a).every((key) => a.env[key] === b.env[key])
  );
}

export async function registerMcp(
  claude: ClaudeCliPort,
  desired: McpRegistration,
): Promise<McpRegisterResult> {
  const current = await claude.mcpGet(MCP_SERVER_NAME);
  if (current && sameRegistration(current, desired)) return "unchanged";
  if (current) await claude.mcpRemove(MCP_SERVER_NAME);
  await claude.mcpAdd(MCP_SERVER_NAME, desired);
  return current ? "replaced" : "added";
}

/** Removes the registration if it exists. */
export async function unregisterMcp(claude: ClaudeCliPort): Promise<"removed" | "absent"> {
  if (!(await claude.mcpGet(MCP_SERVER_NAME))) return "absent";
  await claude.mcpRemove(MCP_SERVER_NAME);
  return "removed";
}
