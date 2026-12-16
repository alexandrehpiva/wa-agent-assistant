/**
 * Installer ports. All external I/O (launchctl, `claude`, disk) goes through here, so no test touches the
 * real launchd, `~/.claude.json` or `~/Library/LaunchAgents`.
 */
import type { ServiceManagerKind, SystemctlPort } from "../core/systemd.js";

/** State of a service according to `launchctl print`. */
export interface LaunchctlState {
  loaded: boolean;
  /** E.g. `running`, `waiting`; absent if not loaded. */
  state?: string;
  pid?: number;
}

export interface LaunchctlPort {
  /** `launchctl bootstrap <domain> <plist>`. */
  bootstrap(domain: string, plistPath: string): Promise<void>;
  /** `launchctl bootout <domain>/<label>`; does not fail if the service is not loaded. */
  bootout(domain: string, label: string): Promise<void>;
  /** `launchctl kickstart [-k] <domain>/<label>`. */
  kickstart(domain: string, label: string, kill: boolean): Promise<void>;
  /** `launchctl print <domain>/<label>` (read-only). */
  print(domain: string, label: string): Promise<LaunchctlState>;
}

/** How an MCP server is registered in Claude Code. */
export interface McpRegistration {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ClaudeCliPort {
  /** Output of `claude --version` (e.g. `2.1.0 (Claude Code)`). */
  version(): Promise<string>;
  /**
   * `claude auth status`. `authMethod` is the login method Claude Code reports (for example `claude.ai` for a
   * subscription login); absent or `null` when the output does not say.
   */
  authStatus(): Promise<{ loggedIn: boolean; detail: string; authMethod?: string | null }>;
  /** `user`-scope registration of the server; `null` if it does not exist. */
  mcpGet(name: string): Promise<McpRegistration | null>;
  /** `claude mcp add --scope user <name> [--env K=V] -- <command> <args...>`. */
  mcpAdd(name: string, registration: McpRegistration): Promise<void>;
  /** `claude mcp remove <name> --scope user`. */
  mcpRemove(name: string): Promise<void>;
}

export interface InstallFs {
  /** File content, or `null` if it does not exist. */
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string, mode: number): Promise<void>;
  mkdir(path: string, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  remove(path: string): Promise<void>;
  stat(path: string): Promise<{ exists: boolean; mode: number }>;
}

export {
  ServiceManager,
  type ServiceManagerKind,
  type SystemctlPort,
  type SystemctlUnitState,
} from "../core/systemd.js";

/** Everything the installer needs to know about the environment. */
export interface InstallEnv {
  launchctl: LaunchctlPort;
  /** `null` = `claude` not found. */
  claude: ClaudeCliPort | null;
  /** Absolute path of `claude` (goes into the plist PATH), if found. */
  claudePath: string | null;
  fs: InstallFs;
  nodeVersion: string;
  /** Stable absolute path of `node` (the brew symlink, not the versioned Cellar). */
  nodePath: string;
  /** The package's `dist/cli/main.js`. */
  cliEntry: string;
  /** The package's `dist/mcp/main.js`. */
  mcpEntry: string;
  /** Both files above exist (build done). */
  entriesExist: () => Promise<boolean>;
  stateDir: string;
  /** Present only when `--home`/`WA_AGENT_HOME` is customized. */
  customHome?: string;
  configPath: string;
  /** `~/Library/LaunchAgents`. */
  launchAgentsDir: string;
  uid: number;
  /** Does the daemon answer on the socket? */
  daemonRunning: () => Promise<boolean>;
  /** Absent = `launchd` (nothing changes on macOS). `systemd` selects the user-unit branch below. */
  serviceManager?: ServiceManagerKind;
  /** Port for `systemctl --user`; required when `serviceManager` is `systemd`. */
  systemctl?: SystemctlPort;
  /** `~/.config/systemd/user` (respects `XDG_CONFIG_HOME`); required when `serviceManager` is `systemd`. */
  userUnitsDir?: string;
  /** Running inside WSL (`isWsl`): only changes the wording of the "systemd is not available" error. */
  inWsl?: boolean;
  /** Text of `/proc/version`, read only inside WSL (tells WSL1 from WSL2). `null` = unreadable. */
  readProcVersion?: () => Promise<string | null>;
}

export const DEFAULT_LABEL = "com.wa-agent-assistant.daemon";
export const MCP_SERVER_NAME = "wa";
