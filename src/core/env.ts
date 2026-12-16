/**
 * Single access point to the process environment. No other file in `src` reads `process.env` directly:
 * keys are named here and code that needs the whole environment (passing it to a child, allowlist filtering) uses
 * `processEnv()`. Values and defaults of each key stay with whoever reads them; this module changes none of them.
 */

/** Name of each environment variable the project reads. */
export const EnvKey = {
  Home: "HOME",
  Path: "PATH",
  TmpDir: "TMPDIR",
  Lang: "LANG",
  AnthropicApiKey: "ANTHROPIC_API_KEY",
  AgentHome: "WA_AGENT_HOME",
  /** Communication language (`en-US`, `pt-BR`...); wins over `language` in config.json. */
  AgentLang: "WA_AGENT_LANG",
  /** State directory of the optional subjects panel (`wa-agent-assistant-panel`); holds `agent.json`. */
  PanelHome: "WA_PANEL_HOME",
  /** State directory of the `claude-accounts` CLI (registry and reservations, read-only here). */
  ClaudeAccountsHome: "CCA_HOME",
  DaemonCmd: "WA_DAEMON_CMD",
  DbDriver: "WA_DB_DRIVER",
  PermTtlMs: "WA_PERM_TTL_MS",
  NotifyToken: "WA_NOTIFY_TOKEN",
  McpToken: "WA_MCP_TOKEN",
  RunToken: "WA_RUN_TOKEN",
  GroupBrowser: "WA_GROUP_BROWSER",
  AgentVaultSocket: "AGENT_VAULT_SOCKET",
  /** Path of the owner-channel socket (default `~/.owner-channel/owner-channel.sock`). */
  OwnerChannelSocket: "OWNER_CHANNEL_SOCKET",
  CursorDesktopBridgeDir: "CURSOR_DESKTOP_BRIDGE_DIR",
  CursorUserDataDir: "CURSOR_USER_DATA_DIR",
  SshConnection: "SSH_CONNECTION",
  SshTty: "SSH_TTY",
  SshClient: "SSH_CLIENT",
  /** Set by WSL2 inside every distribution; its presence is how this project recognizes WSL. */
  WslDistroName: "WSL_DISTRO_NAME",
  /** Set by WSL2 when Windows interop is on (`wslpath`, `powershell.exe`, `explorer.exe` reachable). */
  WslInterop: "WSL_INTEROP",
  /** Per-user systemd runtime directory (`/run/user/<uid>`); present when a user systemd session exists. */
  XdgRuntimeDir: "XDG_RUNTIME_DIR",
  /** Base of the per-user configuration directories (default `~/.config`). */
  XdgConfigHome: "XDG_CONFIG_HOME",
} as const;

export type EnvKeyName = (typeof EnvKey)[keyof typeof EnvKey];

/** The process environment (the same object as `process.env`, read on each call). */
export function processEnv(): NodeJS.ProcessEnv {
  return process.env;
}

/** Reads a key from an environment (default: the process one). */
export function readEnv(key: EnvKeyName, env: NodeJS.ProcessEnv = processEnv()): string | undefined {
  return env[key];
}
