/**
 * Launch profile for `claude -p`: pure functions that produce the argv, the `--settings` object and the child
 * environment. Nothing here spawns a process or reads the disk; the runner consumes the result.
 *
 * Principles: the child is NOT a free process running with the account owner's uid. No user configuration
 * (`--setting-sources ""`), no MCP servers beyond the ones we build, no skills, native tools only through an
 * allowlist, permission always through the permission tool, Bash sandboxed and the environment allowlisted.
 *
 * Permission mode: the default for every kind of run is `auto`. `bypass` (`--dangerously-skip-permissions`)
 * exists only in a DELEGATED run and only when the owner granted that target (`resolveLaunchMode` returns
 * `bypass`); the assistant's main conversation and the wake-up run refuse any bypass.
 * `--allow-dangerously-skip-permissions`, `bypassPermissions` and `acceptEdits` never appear. `dontAsk` is
 * neither the default nor a fallback: only the read-only mode of a delegated session keeps it (a `plan` mode
 * would block the MCP notify tool).
 */
import type { LaunchProfile } from "../../core/agent-ports.js";
import {
  BROWSER_ALLOWED_TOOLS,
  BROWSER_DENIED_TOOLS,
  BROWSER_SERVER_NAME,
  type BrowserServerSpec,
  browserSystemPrompt,
} from "../../core/browser-tools.js";
import { PROVIDER_ENV_KEYS, type ProviderLaunch } from "../../core/model-provider.js";
import { isLinuxLike, type PlatformKind } from "../../core/platform.js";

/** Name of the permission tool's MCP server and of the tool (Claude's `mcp__<server>__<tool>` naming). */
export const PERMISSION_SERVER_NAME = "wa-perm";
export const PERMISSION_TOOL_NAME = "wa_agent_permission";
export const PERMISSION_TOOL = `mcp__${PERMISSION_SERVER_NAME}__${PERMISSION_TOOL_NAME}`;
/** MCP server that notifies sessions (same name as in `sessions/notify`; the runner layer does not import from there). */
export const NOTIFY_MCP_SERVER_NAME = "wa-notify";
/** Server name of the account switcher (`cca mcp`) in the assistant's `--mcp-config`; its tools are `mcp__cca__*`. */
export const CCA_MCP_SERVER_NAME = "cca";
export const CCA_TOOL_PREFIX = `mcp__${CCA_MCP_SERVER_NAME}__`;
/** The cca tools that only read; pre-approved. `cca_swap` and `cca_undo` go through the permission tool and the tier table. */
export const CCA_READ_TOOLS: readonly string[] = [
  `${CCA_TOOL_PREFIX}cca_status`,
  `${CCA_TOOL_PREFIX}cca_recommend`,
];

/** Parent environment variables the child may inherit. Everything else is dropped. */
export const ENV_ALLOWLIST: readonly string[] = [
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "TZ",
  "WA_AGENT_HOME",
];

/** Prefixes that NEVER reach the child, not even through `extraEnv` (billing and Claude configuration). */
const FORBIDDEN_ENV_PATTERNS: readonly RegExp[] = [
  /^ANTHROPIC_/i,
  /^CLAUDE_CODE_/i,
  /^CLAUDE_CONFIG_DIR$/i,
  /^AWS_/i,
  /^(GH|GITHUB)_/i,
  /^(OPENAI|GOOGLE|AZURE)_/i,
  /^CURSOR_/i,
];

/**
 * Credentials and private data that no headless profile needs to read. They apply as `Read` rules and, without
 * the suffix, go into the sandbox `denyRead`. `~` is expanded by Claude itself.
 */
const SENSITIVE_READ_GLOBS: readonly string[] = [
  "~/.gnupg/**",
  "~/.netrc",
  "~/.npmrc",
  "~/.pgpass",
  "~/.docker/**",
  "~/.kube/**",
  "~/.config/**",
  "~/.claude.json",
  "~/.zsh_history",
  "~/.bash_history",
  "~/.local/share/fish/**",
  "~/Library/Application Support/**",
  "~/Library/Cookies/**",
  "~/Library/Safari/**",
  "~/Library/Mail/**",
  "~/Library/Messages/**",
  "**/.env",
  "**/.env.*",
];

/** Directories and files the sandbox denies to Bash (besides the daemon state). Browsers included. */
const SANDBOX_DENY_READ: readonly string[] = [
  "~/.wa-agent",
  "~/.ssh",
  "~/.aws",
  "~/.config/gh",
  "~/Library/Keychains",
  "~/.claude",
  "~/.claude.json",
  "~/.gnupg",
  "~/.netrc",
  "~/.npmrc",
  "~/.docker",
  "~/.kube",
  "~/Library/Application Support/Google/Chrome",
  "~/Library/Application Support/BraveSoftware",
  "~/Library/Application Support/Firefox",
  "~/Library/Application Support/Microsoft Edge",
  "~/Library/Application Support/Arc",
  "~/Library/Safari",
  "~/Library/Cookies",
];

/**
 * The assistant's `permissions.deny` rules. `~` is expanded by Claude itself. Write denials are `Edit(...)`
 * rules, which also cover the Write tool; a `Write(...)` rule did not block writes in testing (a table test
 * guarantees no `Write(...)` rule comes back).
 */
export const ASSISTANT_DENY_RULES: readonly string[] = [
  "Bash(wa *)",
  "Bash(*wa-agent*)",
  "Bash(*daemon.sock*)",
  "Bash(launchctl *)",
  "Bash(osascript *)",
  "Bash(security *)",
  "Read(~/.wa-agent/**)",
  "Edit(~/.wa-agent/**)",
  "Read(~/.ssh/**)",
  "Read(~/.aws/**)",
  "Read(~/.config/gh/**)",
  "Read(~/Library/Keychains/**)",
  ...SENSITIVE_READ_GLOBS.map((glob) => `Read(${glob})`),
  "Read(~/.claude/**)",
  "Edit(~/.claude/**)",
  "Edit(~/Library/LaunchAgents/**)",
  "Edit(**/.claude/**)",
  "Edit(**/.mcp.json)",
  "Edit(**/CLAUDE.md)",
  "WebFetch",
  "WebSearch",
  // Daemon runs do not talk to the owner's other sessions (nor list them): a message between sessions would carry
  // text from a tainted run into a session running in bypass, outside the daemon's taint control.
  "SendMessage",
  "ListAgents",
];

/**
 * Extra denials on Linux and WSL, the equivalents of the macOS-only rules above (`launchctl`, `security`, Keychain,
 * browser profiles, LaunchAgents). They only ADD to `ASSISTANT_DENY_RULES`: the macOS set is unchanged and every
 * portable rule stays on every platform. Selected by `platformDenyRules`.
 *
 * - `systemctl`, `loginctl`: manage services and user sessions (the `launchctl` equivalent: persistence, and
 *   stopping or replacing the daemon).
 * - `secret-tool`: reads the desktop keyring through libsecret (the `security` equivalent).
 * - `notify-send`: raises a desktop notification that looks like it came from the system (the `osascript` rule
 *   already covers `display notification` on macOS); the daemon notifies the owner through its own dispatcher.
 * - Browser profiles and `~/.mozilla`: cookies and saved logins. `~/.config/**` is already a `Read` rule, so those
 *   are explicit duplicates that survive a change of the broad glob; `~/.mozilla` and the keyring are new.
 * - `~/.config/systemd/user`: where user units live (the `~/Library/LaunchAgents` equivalent), so it is `Edit`.
 */
export const LINUX_EXTRA_DENY_RULES: readonly string[] = [
  "Bash(systemctl *)",
  "Bash(loginctl *)",
  "Bash(secret-tool *)",
  "Bash(notify-send *)",
  "Read(~/.config/google-chrome/**)",
  "Read(~/.config/chromium/**)",
  "Read(~/.config/BraveSoftware/**)",
  "Read(~/.config/microsoft-edge/**)",
  "Read(~/.mozilla/**)",
  "Read(~/.local/share/keyrings/**)",
  "Edit(~/.config/systemd/user/**)",
];

/**
 * Extra denials inside WSL: the interop commands run on the Windows side, outside the Linux sandbox and the
 * Linux paths above, with the owner's Windows rights (scripts, the clipboard, the browser, `wsl.exe` itself).
 */
export const WSL_EXTRA_DENY_RULES: readonly string[] = [
  "Bash(powershell.exe *)",
  "Bash(pwsh.exe *)",
  "Bash(cmd.exe *)",
  "Bash(explorer.exe *)",
  "Bash(wsl.exe *)",
  "Bash(wslview *)",
];

/** Sandbox read denials added on Linux and WSL, next to `SANDBOX_DENY_READ` (which stays the macOS list). */
export const LINUX_SANDBOX_DENY_READ: readonly string[] = [
  "~/.config/google-chrome",
  "~/.config/chromium",
  "~/.config/BraveSoftware",
  "~/.config/microsoft-edge",
  "~/.mozilla",
  "~/.local/share/keyrings",
];

/** Sandbox write denials added on Linux and WSL, next to `~/Library/LaunchAgents`. */
export const LINUX_SANDBOX_DENY_WRITE: readonly string[] = ["~/.config/systemd/user"];

/** Permission deny rules that only exist on this platform (macOS and unsupported platforms: none). */
export function platformDenyRules(platform: PlatformKind): readonly string[] {
  if (platform === "wsl") return [...LINUX_EXTRA_DENY_RULES, ...WSL_EXTRA_DENY_RULES];
  return isLinuxLike(platform) ? LINUX_EXTRA_DENY_RULES : [];
}

/**
 * Owner files that an `auto` session (no bypass) never edits, neither through Edit/Write nor through the sandboxed
 * Bash: keys, shell startup files, user configuration and git hooks. Under an owner-granted bypass these do NOT
 * apply (the owner accepted the risk); only the daemon's own protections remain (state, LaunchAgents, mcp-config,
 * the vault's CLAUDE.md), which are in `ASSISTANT_DENY_RULES`.
 */
export const AUTO_PROTECTED_HOME_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.zshrc",
  "~/.zprofile",
  "~/.zshenv",
  "~/.bashrc",
  "~/.bash_profile",
  "~/.profile",
  "~/.config",
];

export const AUTO_EXTRA_EDIT_DENY_RULES: readonly string[] = [
  "Edit(~/.ssh/**)",
  "Edit(~/.zshrc)",
  "Edit(~/.zprofile)",
  "Edit(~/.zshenv)",
  "Edit(~/.bashrc)",
  "Edit(~/.bash_profile)",
  "Edit(~/.profile)",
  "Edit(~/.config/**)",
  "Edit(**/.git/hooks/**)",
];

/** Flag that turns bypass on (only in a delegated run the owner granted). */
export const BYPASS_FLAG = "--dangerously-skip-permissions";

/** Argv flags that must never appear (also checked by the runner before spawning). */
const FORBIDDEN_ARGV: readonly string[] = [
  "--allow-dangerously-skip-permissions",
  "bypassPermissions",
  "acceptEdits",
  "--bare",
];

export interface BaseProfileOptions {
  /** The owner's HOME directory (expands the sandbox paths). */
  home: string;
  /** The daemon state directory (`~/.wa-agent` or `WA_AGENT_HOME`). */
  stateDir: string;
  /** Parent environment (for example `process.env`); only the allowlist passes. */
  parentEnv: NodeJS.ProcessEnv;
  /** Explicit caller variables (run token etc.); forbidden ones are dropped. */
  extraEnv?: Record<string, string>;
  model: string;
  effort?: string;
  fallbackModel?: string | null;
  /**
   * `--disallowedTools` for the permission tool. On by default: testing (claude 2.1.325) confirmed the mechanism
   * keeps calling the tool while it stays hidden from the model.
   */
  hidePermissionTool?: boolean;
  /**
   * Config directories of the queued accounts (`assistant.backends[].configDir`), ALL of them, including the one
   * that runs: denied for reading and writing like `~/.claude`, in the rules and in the sandbox. `claude` reads its
   * own directory outside of these rules.
   */
  accountDirs?: readonly string[];
  /**
   * Platform that selects the extra Linux/WSL denials. Absent = `macos`: the rules are exactly the macOS ones.
   * The callers that run the real daemon pass `platformKind()`.
   */
  platform?: PlatformKind;
}

/** Permission mode of a delegated run: `auto` (default) or `bypass` (only through `resolveLaunchMode`). */
export type DelegatedLaunchMode = "auto" | "bypass";

export interface AssistantProfileOptions extends BaseProfileOptions {
  /** Cwd of the assistant's runs (`<state>/assistant/workspace`). */
  workspaceDir: string;
  /** Native tools offered (`--tools`); empty = MCP only. */
  builtinTools?: readonly string[];
  /** Enabling Bash is an escalation: it adds `Bash` to the native tools. */
  allowBash?: boolean;
  /** Pre-approved tools (`--allowedTools`): only the T0 list, exact names. */
  allowedTools: readonly string[];
  appendSystemPrompt?: string;
  /**
   * Permission mode of the main conversation and of the wake-up run: always `auto`. `default` is only the
   * configuration fallback key, in case `auto` turns out to make the permission tool unnecessary.
   * Any other value is refused: the assistant never runs in bypass.
   */
  permissionMode?: "auto" | "default";
  /** Ephemeral run (notification wake-up, revival): `--no-session-persistence`, nothing to resume. */
  ephemeral?: boolean;
}

const READ_TOOL_NAMES = ["Read", "Glob", "Grep"] as const;

export type DelegatedMode = "readonly" | "approve-each" | "auto";

/** Tools of an `auto` session: those of an ordinary owner session, including the web ones. */
export const AUTO_BUILTIN_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "WebFetch",
  "WebSearch",
  "Task",
  "TodoWrite",
  "Skill",
] as const;

/** HTTP MCP server of the group browser and the closed list of its tools. */
export const GROUP_BROWSER_SERVER_NAME = "gbrowser";
export const GROUP_BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_wait",
  "browser_screenshot",
  "browser_back",
  "browser_tabs",
] as const;
/**
 * Tools of the group's shopping list, on the SAME daemon MCP server (the `gbrowser` name is historical: the server
 * now serves the browser and/or the list, depending on the group's purpose). Closed list; each one only touches the
 * list of the group the run belongs to.
 */
export const GROUP_LIST_TOOL_NAMES = [
  "list_show",
  "list_add",
  "list_mark_bought",
  "list_remove",
  "list_clear_bought",
] as const;
/** `mcp__<server>__` prefix of the group browser tools (derived from the server name). */
export const GROUP_BROWSER_TOOL_PREFIX = `mcp__${GROUP_BROWSER_SERVER_NAME}__`;
export const GROUP_BROWSER_TOOLS: readonly string[] = GROUP_BROWSER_TOOL_NAMES.map(
  (name) => `${GROUP_BROWSER_TOOL_PREFIX}${name}`,
);
export const GROUP_LIST_TOOLS: readonly string[] = GROUP_LIST_TOOL_NAMES.map(
  (name) => `${GROUP_BROWSER_TOOL_PREFIX}${name}`,
);

/** The only tools of the group assistant: web search, nothing that reads, writes or executes. */
export const GROUP_BUILTIN_TOOLS = ["WebSearch", "WebFetch"] as const;

/**
 * Extra denials of the group profile, on top of `ASSISTANT_DENY_RULES` (defense in depth: `--tools` already hides
 * whatever is not on the list). No tool that reads or writes files, runs commands, calls another agent or uses a
 * daemon MCP server (`wa`, `wa-perm`, `wa-notify`).
 */
export const GROUP_EXTRA_DENY_RULES: readonly string[] = [
  "Bash",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
  "NotebookEdit",
  "Skill",
  "Agent",
  "Task",
  "TodoWrite",
  `mcp__wa`,
  `mcp__${PERMISSION_SERVER_NAME}`,
  `mcp__${NOTIFY_MCP_SERVER_NAME}`,
];

export interface GroupProfileOptions extends BaseProfileOptions {
  appendSystemPrompt?: string;
  /** Allows the daemon browser tools (`mcp__gbrowser__*`), no other MCP tool. */
  browser?: boolean;
  /** Allows the group's shopping list tools (`mcp__gbrowser__list_*`). */
  list?: boolean;
}

export interface DelegatedProfileOptions extends BaseProfileOptions {
  /** Registered cwd of the target session (already validated inside `sessions.roots` by the caller). */
  sessionCwd: string;
  mode: DelegatedMode;
  /** Only in `approve-each`; default: read, edit, write and Bash under the permission tool. */
  builtinTools?: readonly string[];
  /**
   * Mode decided by `resolveLaunchMode` of the grants service. Default `auto`. `bypass` only applies in the
   * write modes (`approve-each`): read-only keeps `dontAsk` and its fixed list of read tools.
   */
  launchMode?: DelegatedLaunchMode;
  /**
   * Isolated browser: only applies with `mode: "auto"` (with or without bypass); ignored in the other modes.
   * Allows the short list of `mcp__playwright__*` tools, denies the rest of the package and appends the conduct
   * instruction to the system prompt. The server itself is built by the daemon in `buildMcpConfig`.
   */
  browser?: boolean;
}

/**
 * Connection timeout of the child's MCP servers (Claude Code's `MCP_TIMEOUT`, in ms; its default is 30 s).
 * Under a loaded machine `wa` and `wa-perm` exceeded 30 s several times (the slowest one that still connected took
 * 36 s) and `claude` carried on WITHOUT tools: the model wrote the call as plain text. 90 s covers the observed
 * load with room to spare; a server that still fails to connect makes the runner end the run (`tools_unavailable`).
 */
export const MCP_CONNECT_TIMEOUT_MS = 90_000;

function withMcpTimeout(extraEnv: Record<string, string> | undefined): Record<string, string> {
  return { MCP_TIMEOUT: String(MCP_CONNECT_TIMEOUT_MS), ...(extraEnv ?? {}) };
}

/** Filters the parent environment through the allowlist and adds `extraEnv` without the forbidden keys. */
export function buildChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> = {},
  fallbackHome?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = parentEnv[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  if (env.HOME === undefined && fallbackHome !== undefined) env.HOME = fallbackHome;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (isForbiddenEnvKey(key)) continue;
    env[key] = value;
  }
  return env;
}

export function isForbiddenEnvKey(key: string): boolean {
  return FORBIDDEN_ENV_PATTERNS.some((re) => re.test(key));
}

/** The runner's second barrier: removes forbidden keys from an already built environment. */
export function scrubEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !isForbiddenEnvKey(key)));
}

/**
 * Child environment for a queued account. Cleans first (a `CLAUDE_CONFIG_DIR` coming from the profile or from
 * `extraEnv` is still removed) and only then injects the directory of the account the daemon chose. `null` = the
 * `~/.claude` account.
 */
export function withAccountConfigDir(
  env: Record<string, string>,
  configDir: string | null,
): Record<string, string> {
  const clean = scrubEnv(env);
  return configDir === null ? clean : { ...clean, CLAUDE_CONFIG_DIR: configDir };
}

/**
 * Child environment for the run's provider. Cleans first (no `ANTHROPIC_*`/`CLAUDE_*` coming from the profile or
 * from `extraEnv`) and only then injects the provider variables, and only those on the closed `PROVIDER_ENV_KEYS`
 * list. A key outside the list is a programming error: it throws, so the run never leaves with a credential where
 * it should not.
 */
export function withProviderEnv(
  env: Record<string, string>,
  providerEnv: ProviderLaunch["env"],
): Record<string, string> {
  const allowed: readonly string[] = PROVIDER_ENV_KEYS;
  const out = scrubEnv(env);
  for (const [key, value] of Object.entries(providerEnv)) {
    if (!allowed.includes(key)) throw new Error(`provider env key not allowed: ${key}`);
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * Swaps the argv model for the provider's. `model: null` keeps the profile's; `fallbackModel: null` removes
 * `--fallback-model` (the provider does not serve the fallback model), `keep` retains it and a string replaces it.
 */
export function withProviderModel(
  argv: readonly string[],
  launch: Pick<ProviderLaunch, "model" | "fallbackModel">,
): string[] {
  const out = [...argv];
  const modelIdx = out.indexOf("--model");
  if (launch.model !== null && modelIdx >= 0 && modelIdx + 1 < out.length) out[modelIdx + 1] = launch.model;
  const fbIdx = out.indexOf("--fallback-model");
  if (fbIdx >= 0 && fbIdx + 1 < out.length) {
    if (launch.fallbackModel === null) out.splice(fbIdx, 2);
    else if (launch.fallbackModel !== "keep") out[fbIdx + 1] = launch.fallbackModel;
  }
  return out;
}

function expandTilde(path: string, home: string): string {
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Path syntax of the permission rules: `//abs` is a system absolute path; `/abs` with one slash is relative to
 * the project root (testing showed the one-slash form did NOT block reading).
 */
export function permissionRulePath(absolutePath: string): string {
  return `/${absolutePath}`;
}

/** Deny rules including the real state directory when it is not `~/.wa-agent`, and the account directories. */
function denyRules(
  stateDir: string,
  home: string,
  accountDirs: readonly string[],
  allowWeb = false,
  protectUser = false,
  extraDeny: readonly string[] = [],
  platform: PlatformKind = "macos",
): string[] {
  // `deny` beats `allow` and `--tools` (measured on claude 2.1.330): with WebFetch/WebSearch denied the tool
  // disappears from the model even when pre-approved. Only `auto` and bypass allow them; the others stay denied.
  const rules = ASSISTANT_DENY_RULES.filter((r) => !(allowWeb && (r === "WebFetch" || r === "WebSearch")));
  if (protectUser) rules.push(...AUTO_EXTRA_EDIT_DENY_RULES);
  rules.push(...extraDeny);
  rules.push(...platformDenyRules(platform));
  // The daemon secrets directory (Linux file-backed secrets). `<state>/**` already covers it, also with a custom
  // `WA_AGENT_HOME`; the explicit rule keeps it denied if the state rules are ever narrowed.
  if (isLinuxLike(platform)) rules.push(`Read(${permissionRulePath(stateDir)}/secrets/**)`);
  const defaultState = `${home}/.wa-agent`;
  if (stateDir !== defaultState) {
    const p = permissionRulePath(stateDir);
    rules.push(`Read(${p}/**)`, `Edit(${p}/**)`);
  }
  for (const dir of accountDirs) {
    const p = permissionRulePath(dir);
    rules.push(`Read(${p}/**)`, `Edit(${p}/**)`);
  }
  return dedupe(rules);
}

function sandboxSettings(
  stateDir: string,
  home: string,
  accountDirs: readonly string[],
  allowWrite: string[],
  extraDenyWrite: readonly string[] = [],
  platform: PlatformKind = "macos",
): Record<string, unknown> {
  const linux = isLinuxLike(platform);
  // The state directory also covers the runtime directory (`<state>/runtime`, where mcp.json lives).
  const denyRead = dedupe(
    [
      ...SANDBOX_DENY_READ,
      ...(linux ? [...LINUX_SANDBOX_DENY_READ, `${stateDir}/secrets`] : []),
      stateDir,
      ...accountDirs,
    ].map((p) => expandTilde(p, home)),
  );
  const denyWrite = dedupe(
    [
      "~/.wa-agent",
      "~/Library/LaunchAgents",
      ...(linux ? LINUX_SANDBOX_DENY_WRITE : []),
      "~/.claude",
      stateDir,
      ...accountDirs,
      ...extraDenyWrite,
    ].map((p) => expandTilde(p, home)),
  );
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: { denyRead, denyWrite, allowWrite },
    network: { allowedDomains: [] },
  };
}

function commonSettings(
  stateDir: string,
  home: string,
  accountDirs: readonly string[],
  allowWrite: string[],
  allowWeb = false,
  protect: { user: boolean; gitHooksOf?: string } = { user: false },
  extraDeny: readonly string[] = [],
  platform: PlatformKind = "macos",
): Record<string, unknown> {
  const extraDenyWrite = protect.user
    ? [...AUTO_PROTECTED_HOME_PATHS, ...(protect.gitHooksOf ? [`${protect.gitHooksOf}/.git/hooks`] : [])]
    : [];
  return {
    permissions: {
      deny: denyRules(stateDir, home, accountDirs, allowWeb, protect.user, extraDeny, platform),
    },
    sandbox: sandboxSettings(stateDir, home, accountDirs, allowWrite, extraDenyWrite, platform),
    // Defense in depth: `--setting-sources ""` already loads no hook.
    disableAllHooks: true,
    // No message from another session enters a daemon run (`--settings` takes precedence over the user's).
    crossSessionInbound: "refuse",
  };
}

function commonArgv(opts: BaseProfileOptions): string[] {
  const argv = ["--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"];
  argv.push("--model", opts.model);
  if (opts.effort) argv.push("--effort", opts.effort);
  if (opts.fallbackModel) argv.push("--fallback-model", opts.fallbackModel);
  return argv;
}

/** Profile of the assistant's own runs. */
export function buildAssistantProfile(opts: AssistantProfileOptions): LaunchProfile {
  const tools = dedupe([...(opts.builtinTools ?? []), ...(opts.allowBash ? ["Bash"] : [])]);
  const argv = commonArgv(opts);
  const mode = opts.permissionMode ?? "auto";
  if ((mode as string) !== "auto" && (mode as string) !== "default") {
    throw new Error("the assistant profile never runs in bypass or any other permission mode");
  }
  argv.push("--tools", tools.join(","));
  if (mode === "auto") argv.push("--permission-mode", "auto");
  if (opts.ephemeral) argv.push("--no-session-persistence");
  argv.push("--permission-prompt-tool", PERMISSION_TOOL);
  if (opts.allowedTools.length > 0) argv.push("--allowedTools", opts.allowedTools.join(","));
  if (opts.hidePermissionTool !== false) argv.push("--disallowedTools", PERMISSION_TOOL);
  if (opts.appendSystemPrompt) argv.push("--append-system-prompt", opts.appendSystemPrompt);
  return {
    kind: "assistant",
    launchMode: "auto",
    argv,
    settings: commonSettings(
      opts.stateDir,
      opts.home,
      opts.accountDirs ?? [],
      [opts.workspaceDir],
      false,
      { user: false },
      [],
      opts.platform,
    ),
    env: buildChildEnv(opts.parentEnv, withMcpTimeout(opts.extraEnv), opts.home),
  };
}

/**
 * Profile of the group assistant. More restricted than the own-chat one: only `WebSearch` and `WebFetch`, `dontAsk`
 * mode (whatever is not on the list is denied without asking anyone), no permission tool, no MCP at all, no
 * persisted session and no writable directory. The returned text is the only output; the daemon chooses the
 * destination.
 */
export function buildGroupProfile(opts: GroupProfileOptions): LaunchProfile {
  const argv = commonArgv(opts);
  const tools = GROUP_BUILTIN_TOOLS.join(",");
  argv.push("--tools", tools);
  argv.push("--permission-mode", "dontAsk");
  argv.push("--no-session-persistence");
  argv.push(
    "--allowedTools",
    [
      ...GROUP_BUILTIN_TOOLS,
      ...(opts.browser ? GROUP_BROWSER_TOOLS : []),
      ...(opts.list ? GROUP_LIST_TOOLS : []),
    ].join(","),
  );
  if (opts.appendSystemPrompt) argv.push("--append-system-prompt", opts.appendSystemPrompt);
  return {
    kind: "group",
    launchMode: "auto",
    argv,
    settings: commonSettings(
      opts.stateDir,
      opts.home,
      opts.accountDirs ?? [],
      [],
      true,
      { user: false },
      GROUP_EXTRA_DENY_RULES,
      opts.platform,
    ),
    env: buildChildEnv(opts.parentEnv, withMcpTimeout(opts.extraEnv), opts.home),
  };
}

/** Profile of runs delegated to an existing session: no `wa` server. */
export function buildDelegatedProfile(opts: DelegatedProfileOptions): LaunchProfile {
  const argv = commonArgv(opts);
  const launchMode: DelegatedLaunchMode = opts.launchMode ?? "auto";
  // Isolated browser: only in the `auto` session. In readonly and approve-each the option is ignored.
  const browser = opts.browser === true && opts.mode === "auto";
  // Reading only inside the session cwd: `Read(//abs/**)` is the absolute path form.
  // Outside it, `dontAsk` denies and `approve-each` asks the owner.
  const scoped = READ_TOOL_NAMES.map((tool) => `${tool}(${permissionRulePath(opts.sessionCwd)}/**)`).join(
    ",",
  );
  if (opts.mode === "readonly") {
    argv.push("--tools", "Read,Glob,Grep");
    argv.push("--permission-mode", "dontAsk");
    argv.push("--allowedTools", scoped);
  } else {
    const tools = (
      opts.builtinTools ??
      (opts.mode === "auto" ? [...AUTO_BUILTIN_TOOLS] : ["Read", "Glob", "Grep", "Edit", "Write", "Bash"])
    ).join(",");
    argv.push("--tools", tools);
    // `auto` session: web search without asking on every call.
    argv.push(
      "--allowedTools",
      opts.mode === "auto"
        ? [scoped, "WebSearch", "WebFetch", ...(browser ? BROWSER_ALLOWED_TOOLS : [])].join(",")
        : scoped,
    );
    if (launchMode === "bypass") {
      // No permission tool: it is never called in bypass. `--tools` and the deny rules still apply.
      argv.push(BYPASS_FLAG);
    } else {
      argv.push("--permission-mode", "auto");
      argv.push("--permission-prompt-tool", PERMISSION_TOOL);
      if (opts.hidePermissionTool !== false) argv.push("--disallowedTools", PERMISSION_TOOL);
    }
  }
  if (browser) argv.push("--append-system-prompt", browserSystemPrompt());
  return {
    kind: "delegated",
    launchMode: opts.mode === "readonly" ? "auto" : launchMode,
    argv,
    settings: commonSettings(
      opts.stateDir,
      opts.home,
      opts.accountDirs ?? [],
      [opts.sessionCwd],
      opts.mode === "auto" || (opts.mode !== "readonly" && launchMode === "bypass"),
      // An auto session without bypass protects the owner's files; under bypass only the daemon's protections apply.
      { user: opts.mode === "auto" && launchMode !== "bypass", gitHooksOf: opts.sessionCwd },
      browser ? BROWSER_DENIED_TOOLS : [],
      opts.platform,
    ),
    env: buildChildEnv(opts.parentEnv, withMcpTimeout(opts.extraEnv), opts.home),
  };
}

/** `true` if the profile argv allows the browser tools (only a delegated `auto` profile with `browser`). */
export function profileGrantsBrowser(profile: Pick<LaunchProfile, "kind" | "argv">): boolean {
  if (profile.kind !== "delegated") return false;
  const idx = profile.argv.indexOf("--allowedTools");
  const allowed = idx >= 0 ? (profile.argv[idx + 1] ?? "").split(",") : [];
  return BROWSER_ALLOWED_TOOLS.every((tool) => allowed.includes(tool));
}

export interface McpServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The `--mcp-config` object. Assistant: `wa`, (if any) `wa-perm` and (if installed) `cca`. Delegated: no `wa` server
 * (it cannot write to third parties), at most the `approve-each` `wa-perm`, `wa-notify` and, only in `auto`
 * sessions, the isolated browser (`playwright`).
 */
export function buildMcpConfig(
  kind: LaunchProfile["kind"],
  servers: {
    wa?: McpServerSpec;
    permission?: McpServerSpec;
    notify?: McpServerSpec;
    browser?: BrowserServerSpec;
    /** The account switcher; assistant only. */
    cca?: McpServerSpec;
  },
): { mcpServers: Record<string, McpServerSpec> } {
  const mcpServers: Record<string, McpServerSpec> = {};
  // The group assistant carries no MCP server (not even `wa-perm`, even if the runner has a default one).
  // The daemon browser is built separately, by `buildGroupBrowserConfig`.
  if (kind === "group") return { mcpServers };
  if (kind === "assistant" && servers.wa) mcpServers.wa = servers.wa;
  if (kind === "assistant" && servers.cca) mcpServers[CCA_MCP_SERVER_NAME] = servers.cca;
  if (servers.permission) mcpServers[PERMISSION_SERVER_NAME] = servers.permission;
  if (servers.notify) mcpServers[NOTIFY_MCP_SERVER_NAME] = servers.notify;
  // The browser is for delegated runs only: never for the main assistant.
  if (kind === "delegated" && servers.browser) mcpServers[BROWSER_SERVER_NAME] = servers.browser;
  return { mcpServers };
}

/** The group's `--mcp-config` with the daemon browser (HTTP, run token in the header of the 0600 file). */
export function buildGroupBrowserConfig(browser: { url: string; token: string } | undefined): {
  mcpServers: Record<string, unknown>;
} {
  if (!browser) return { mcpServers: {} };
  return {
    mcpServers: {
      [GROUP_BROWSER_SERVER_NAME]: {
        type: "http",
        url: browser.url,
        headers: { Authorization: `Bearer ${browser.token}` },
      },
    },
  };
}

/**
 * Adds tools to the argv `--allowedTools` (for example the notify tool of a delegated run).
 * With no `--allowedTools` in the argv (bypass) there is nothing to add: bypass already allows everything
 * `--tools` offers.
 */
export function withExtraAllowedTools(
  argv: readonly string[],
  extra: readonly string[] | undefined,
): string[] {
  const out = [...argv];
  if (!extra || extra.length === 0) return out;
  const idx = out.indexOf("--allowedTools");
  if (idx < 0 || idx + 1 >= out.length) return out;
  const current = (out[idx + 1] ?? "").split(",").filter((entry) => entry !== "");
  out[idx + 1] = dedupe([...current, ...extra]).join(",");
  return out;
}

/**
 * Validates a final argv before spawning. Returns the refusal reason or `null`. Requires the isolation locks
 * and forbids permission bypass.
 */
export function validateArgv(argv: readonly string[], kind: LaunchProfile["kind"]): string | null {
  for (const bad of FORBIDDEN_ARGV) {
    if (argv.includes(bad)) return `forbidden argument: ${bad}`;
  }
  if (argv.includes(BYPASS_FLAG)) {
    // Bypass is only for a delegated run the owner granted; the assistant conversation never runs this way.
    if (kind !== "delegated") return `forbidden argument: ${BYPASS_FLAG}`;
    if (argv.includes("--permission-prompt-tool"))
      return "bypass cannot be combined with the permission tool";
  }
  const modeIdx = argv.indexOf("--permission-mode");
  if (modeIdx >= 0) {
    const mode = argv[modeIdx + 1];
    if (mode !== "auto" && mode !== "dontAsk" && mode !== "default" && mode !== "plan")
      return `forbidden permission mode: ${mode}`;
    if (mode === "dontAsk" && kind === "assistant") return "dontAsk is never used by the assistant";
    if (argv.includes(BYPASS_FLAG)) return "bypass cannot be combined with a permission mode";
  }
  if (kind === "group") {
    // Only the web tools, no permission tool and always in `dontAsk`.
    if (argv.includes("--permission-prompt-tool")) return "the group profile has no permission tool";
    const toolsIdx = argv.indexOf("--tools");
    const tools = toolsIdx >= 0 ? (argv[toolsIdx + 1] ?? "").split(",") : [];
    const allowed: readonly string[] = GROUP_BUILTIN_TOOLS;
    if (tools.length === 0 || tools.some((tool) => !allowed.includes(tool)))
      return "the group profile only offers the web tools";
    // The only addition to `--allowedTools` is the closed set of daemon browser tools.
    const allowedIdx = argv.indexOf("--allowedTools");
    const granted = allowedIdx >= 0 ? (argv[allowedIdx + 1] ?? "").split(",") : [];
    const okTools: readonly string[] = [...GROUP_BUILTIN_TOOLS, ...GROUP_BROWSER_TOOLS, ...GROUP_LIST_TOOLS];
    if (granted.some((tool) => !okTools.includes(tool)))
      return "the group profile only allows the web tools, the closed browser tools and the closed list tools";
    if (modeIdx < 0 || argv[modeIdx + 1] !== "dontAsk") return "the group profile always runs in dontAsk";
  }
  const srcIdx = argv.indexOf("--setting-sources");
  if (srcIdx < 0 || argv[srcIdx + 1] !== "") return 'missing --setting-sources ""';
  if (!argv.includes("--strict-mcp-config")) return "missing --strict-mcp-config";
  if (!argv.includes("--disable-slash-commands")) return "missing --disable-slash-commands";
  return null;
}
