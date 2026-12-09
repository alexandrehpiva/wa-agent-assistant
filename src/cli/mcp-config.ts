/** Builds ready-to-paste MCP configuration (Claude Code, Claude Desktop, Cursor). */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MCP_SERVER_NAME = "wa";

export const MCP_CLIENTS = ["claude-code", "claude-desktop", "cursor"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

export interface McpLaunch {
  command: string;
  args: string[];
  /** `built` = uses the compiled dist/; `dev` = fallback running the sources directly with tsx. */
  source: "built" | "dev";
}

/**
 * Detects how to start `wa-mcp`: the build at `dist/mcp/main.js` if it exists, otherwise `npx tsx src/mcp/main.ts`.
 * `moduleUrl` is the `import.meta.url` of a file in this package (src/cli or dist/cli).
 */
export function detectMcpLaunch(
  moduleUrl: string,
  exists: (path: string) => boolean = existsSync,
): McpLaunch {
  const here = dirname(fileURLToPath(moduleUrl));
  const root = resolve(here, "..", "..");
  const built = join(root, "dist", "mcp", "main.js");
  if (exists(built)) return { command: "node", args: [built], source: "built" };
  return { command: "npx", args: ["tsx", join(root, "src", "mcp", "main.ts")], source: "dev" };
}

export interface McpConfigOptions {
  launch: McpLaunch;
  /** Custom state directory, propagated through `WA_AGENT_HOME`. */
  home?: string;
}

function envBlock(options: McpConfigOptions): Record<string, string> | undefined {
  return options.home ? { WA_AGENT_HOME: options.home } : undefined;
}

/** POSIX shell literal: unquoted when it only has safe characters, otherwise single-quoted (a `'` becomes `'\''`). */
export function shellQuote(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

/** The `claude mcp add` command line. */
export function claudeCodeCommand(options: McpConfigOptions): string {
  const env = options.home ? ` --env ${shellQuote(`WA_AGENT_HOME=${options.home}`)}` : "";
  const launch = [options.launch.command, ...options.launch.args].map(shellQuote).join(" ");
  return `claude mcp add ${MCP_SERVER_NAME}${env} -- ${launch}`;
}

/** The `{ mcpServers: { wa: ... } }` object used by Claude Desktop and Cursor. */
export function mcpServersJson(options: McpConfigOptions): { mcpServers: Record<string, unknown> } {
  const env = envBlock(options);
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        command: options.launch.command,
        args: options.launch.args,
        ...(env ? { env } : {}),
      },
    },
  };
}

export const MCP_CONFIG_LOCATIONS: Record<Exclude<McpClient, "claude-code">, string> = {
  "claude-desktop":
    "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) or %APPDATA%\\Claude\\claude_desktop_config.json (Windows)",
  cursor: "~/.cursor/mcp.json (global) or .cursor/mcp.json (per project)",
};

export interface McpConfigBundle {
  client: McpClient;
  title: string;
  /** Ready-to-paste text. */
  snippet: string;
  /** Where to paste it. */
  where: string;
}

export function buildMcpConfigs(
  options: McpConfigOptions,
  clients: readonly McpClient[] = MCP_CLIENTS,
): McpConfigBundle[] {
  const json = JSON.stringify(mcpServersJson(options), null, 2);
  const all: Record<McpClient, McpConfigBundle> = {
    "claude-code": {
      client: "claude-code",
      title: "Claude Code",
      snippet: claudeCodeCommand(options),
      where: "Run this command once in your terminal",
    },
    "claude-desktop": {
      client: "claude-desktop",
      title: "Claude Desktop",
      snippet: json,
      where: `Merge into ${MCP_CONFIG_LOCATIONS["claude-desktop"]}, then restart Claude Desktop`,
    },
    cursor: {
      client: "cursor",
      title: "Cursor",
      snippet: json,
      where: `Merge into ${MCP_CONFIG_LOCATIONS.cursor}`,
    },
  };
  return clients.map((c) => all[c]);
}
