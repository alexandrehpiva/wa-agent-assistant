/**
 * Tier table and hard denials of the assistant. The table is DATA: reviewing a tool's tier means editing
 * `TIER_TABLE`. A tool missing from the table falls to T2 (asks for approval), but a test requires an explicit
 * decision for every registered tool.
 *
 * Decision order in `classify`: hard denial -> explicit rule -> default (T2). A hard denial beats everything:
 * protected paths, dangerous shell patterns and control-plane names that are not in the table.
 *
 * Limits: path and command analysis is textual (it neither resolves symlinks nor interprets the shell).
 * It is defense in depth on top of `permissions.deny`, the sandbox and the absence of Bash by default.
 */
import { posix } from "node:path";
import type { Tier, TierPolicy } from "../../core/agent-ports.js";
import { isLinuxLike, type PlatformKind } from "../../core/platform.js";
import { CCA_TOOL_PREFIX } from "../runner/launch-profile.js";

/** Prefix under which Claude Code exposes the tools of the `wa` MCP server. */
export const WA_TOOL_PREFIX = "mcp__wa__";

/** Condition for the rule to apply; when it fails, `otherwise` applies (default T2). */
export type TierCondition = "self_chat" | "untainted" | "media_path" | "workspace_path";

export interface TierRule {
  tier: Tier;
  /** Context condition for the tier to apply. Without context proving it, `otherwise` applies. */
  condition?: TierCondition;
  otherwise?: Tier;
  note?: string;
}

const T0: TierRule = { tier: "T0" };
const T2: TierRule = { tier: "T2" };
const T3: TierRule = { tier: "T3" };

/**
 * Name (without the MCP prefix) -> rule. Covers the `wa_*` tools of `src/mcp/tools.ts`, the module tools
 * (`wa_memory_*`, `wa_transcribe_audio`), the assistant tools (`wa_agent_status`, `wa_sessions_*`,
 * `wa_memory_revert`) and the built-in Claude Code tools.
 */
export const TIER_TABLE: Readonly<Record<string, TierRule>> = {
  // ---- WhatsApp: reads (T0; reads mark the run as tainted in the daemon) ----
  wa_status: T0,
  wa_list_chats: T0,
  wa_get_chat: T0,
  wa_list_messages: T0,
  wa_get_message_context: T0,
  wa_search_messages: T0,
  wa_search_contacts: T0,
  wa_get_contact: T0,
  wa_list_groups: T0,
  wa_get_group_info: T0,
  wa_get_new_messages: T0,
  wa_check_numbers: T0,
  wa_list_drafts: T0,
  wa_list_aliases: T0,
  wa_get_policy: T0,
  wa_list_audit: T0,
  /** Only writes into `<state>/media`. */
  wa_download_media: T0,
  /**
   * Reads the content of a message (text, transcript, image, document text, video frame). Read-only, same chat
   * scope as `wa_get_message_context`; it taints the run through the route when it is not the owner's speech.
   */
  wa_read_message: T0,
  wa_chat_send_file: T0,
  wa_chat_get_message: T0,
  wa_chat_quote_chain: T0,
  /** Only marks the turn's own answer for the owner's bell; it writes nothing else. */
  wa_chat_flag_attention: T0,
  /**
   * Cancels the one request the owner attached to the turn so he can adjust it; the daemon checks the key against the turn,
   * ends nothing else and approves nothing: the requester only gets the fixed instruction to wait.
   */
  wa_owner_request_cancel: T0,
  // `wa_wait_for_messages` blocks the run: it stays out of T0.
  wa_wait_for_messages: T2,

  // ---- WhatsApp: conditional T1 ----
  wa_send_text: {
    tier: "T1",
    condition: "self_chat",
    otherwise: "T2",
    note: "T1 only for the own chat and an untainted run",
  },

  // ---- WhatsApp: T2 (effect visible to third parties) ----
  wa_send_media: T2,
  wa_send_location: T2,
  wa_send_contact: T2,
  wa_send_poll: T2,
  wa_forward_message: T2,
  wa_edit_message: T2,
  wa_create_draft: T2,
  wa_discard_draft: T2,
  wa_react: T2,
  wa_mark_read: T2,
  wa_set_typing: T2,
  wa_star_message: T2,
  wa_pin_chat: T2,
  wa_mute_chat: T2,
  wa_archive_chat: T2,

  // ---- WhatsApp: T3 (control plane and irreversible account actions) ----
  wa_login: T3,
  wa_logout: T3,
  wa_set_alias: T3,
  wa_remove_alias: T3,
  wa_confirm_draft: T3,
  wa_create_group: T3,
  wa_update_group_participants: T3,
  wa_update_group: T3,
  wa_leave_group: T3,
  wa_get_group_invite_link: T3,
  wa_delete_message: T3,
  /**
   * Deletes ONE message of the owner from the owner's own chat, on his side only. The chat is fixed in the daemon and a
   * message the assistant sent or someone else's is refused, so this is not the general `wa_delete_message`. Always T2
   * (a card naming the kind, time and file name), also in a tainted run: there is no condition that lowers it.
   */
  wa_delete_owner_message: T2,
  /** Lists only the owner's own messages in his own chat (ids, kinds, times, file names); read-only. */
  wa_list_owner_messages: T0,

  // ---- assistant modules ----
  wa_agent_status: T0,
  wa_memory_list: T0,
  wa_memory_search: T0,
  wa_memory_get: T0,
  wa_memory_add: { tier: "T1", condition: "untainted", otherwise: "T2" },
  wa_memory_update: { tier: "T1", condition: "untainted", otherwise: "T2" },
  wa_memory_remove: { tier: "T1", condition: "untainted", otherwise: "T2" },
  wa_memory_revert: T3,
  /**
   * Working memory per topic. Reads and writes stay in the assistant's own database and do not act on third
   * parties; a tainted run writes with `unverified` (labeled as untrusted data in the prompt) instead of asking for
   * approval, so the topic in progress is not lost.
   */
  wa_topics_list: T0,
  wa_topics_get: T0,
  wa_topics_save: T0,
  /**
   * Subjects panel (optional add-on, a local web page of the owner): reads are T0. Writes and controls are T0 too, by
   * the same criterion as `wa_topics_save`: they only write into the owner's own local panel (notes, pending items,
   * views, folders, titles, moves, merges), never into WhatsApp or to third parties, an HTML view runs isolated
   * without network access, and every organization step is recorded with its author and can be undone (the owner
   * locks what the assistant must not touch, and the panel limits the steps per hour). Third-party text comes back
   * in `untrusted_*` fields of the reads, which still taint a run by name; the write and control answers hold only
   * ids, numbers and states, so those tools are in the pipeline's list of clean tools and do not taint it.
   * A test fails when a tool of the contract's `PANEL_TOOLS` has no entry here.
   */
  wa_panel_subjects: T0,
  wa_panel_events: T0,
  wa_panel_post: T0,
  wa_panel_resolve: T0,
  wa_panel_view_publish: T0,
  wa_panel_view_update: T0,
  wa_panel_subject_get: T0,
  wa_panel_groups: T0,
  wa_panel_compare: T0,
  wa_panel_find_similar: T0,
  wa_panel_changes: T0,
  wa_panel_group_create: T0,
  wa_panel_group_edit: T0,
  wa_panel_group_archive: T0,
  wa_panel_subject_create: T0,
  wa_panel_subject_rename: T0,
  wa_panel_subject_edit: T0,
  wa_panel_subject_move: T0,
  wa_panel_subject_state: T0,
  wa_panel_events_move: T0,
  wa_panel_pending_rename: T0,
  wa_panel_session_link: T0,
  wa_panel_session_unlink: T0,
  wa_panel_subject_redirect: T0,
  wa_panel_batch: T0,
  wa_panel_undo: T0,
  wa_panel_propose: T0,
  /**
   * Alerts the owner on his own panel and devices only: no third party, no WhatsApp, nothing deleted or sent out. The
   * panel server caps it (a few per minute, a repeat inside ten minutes is the same one), so even a run steered by
   * untrusted text cannot flood him. It is T0 in a tainted run too, like the other panel writes.
   */
  wa_panel_notify: T0,
  wa_sessions_list: T0,
  wa_sessions_search: T0,
  wa_sessions_read: T0,
  wa_sessions_status: T0,
  /** Only counters of the problem diary (no text): pure read. */
  wa_diary_summary: T0,
  /**
   * Only opens an authenticator-code request (preflight and code validated in the daemon). It is T1 and not T3: T3
   * is denied to the assistant and the tool could never run; a tainted run and a chat other than the own are
   * refused inside the service.
   */
  wa_totp_status: T0,
  wa_daemon_restart: { tier: "T1" },
  /** Writes to a session inbox: owner approval; never in a tainted run (T3 = denied). */
  wa_sessions_inbox_send: { tier: "T2", condition: "untainted", otherwise: "T3" },
  /** Moves an already signed note to the right session (no new text): same rule as delivery. */
  wa_sessions_inbox_move: { tier: "T2", condition: "untainted", otherwise: "T3" },
  /** Only inbox facts (counts, short ids, times, reasons), never text: pure read. */
  wa_sessions_inbox_status: T0,
  wa_sessions_send_message: T2,
  wa_sessions_create: T2,
  /** Removes a session created by the assistant from the list; card to the owner (name, last activity, work in progress). */
  wa_sessions_delete: T2,
  /** Routines scheduled through the chat. Listing is free; creating, pausing and deleting ask the owner with a card. */
  wa_routines_list: T0,
  wa_routines_create: T2,
  wa_routines_set_enabled: T2,
  wa_routines_delete: T2,
  // ---- Cursor, claude-session, quit VS Code ----
  wa_cursor_sessions_list: T0,
  wa_cursor_sessions_status: T0,
  wa_cursor_sessions_create: T2,
  wa_cursor_sessions_launch: T2,
  wa_cursor_sessions_inbox_list: T0,
  wa_cursor_sessions_inbox_send: T2,
  wa_cursor_bridge_status: T0,
  wa_cursor_bridge_list_threads: T0,
  wa_cursor_bridge_send: T2,
  wa_claude_session_leaf: T0,
  wa_claude_session_check: T0,
  wa_claude_session_append: { tier: "T2", condition: "untainted", otherwise: "T3" },
  /** Human gate (TOTP) before quitting VS Code. */
  wa_editor_quit_vscode: { tier: "T1" },
  // ---- assisted sessions, notices and unlock ----
  /** Only reads the delegation state (state and fixed phrase); the daemon already marks the run as tainted. */
  wa_sessions_get_delegation: T0,
  /** Owner answer to a session question: no extra approval if the run was not tainted. */
  wa_sessions_answer: {
    tier: "T1",
    condition: "untainted",
    otherwise: "T2",
    note: "the target is validated in the daemon (`ambiguous_target`)",
  },
  /** Answering a delivery question: only when untainted; a tainted run asks for approval. */
  wa_sessions_continue_delegation: { tier: "T1", condition: "untainted", otherwise: "T2" },
  /** Cancelling is a tightening (kills the process group of a delegation). */
  wa_sessions_cancel_delegation: { tier: "T1" },
  /** Muting notices is a tightening; turning them back on is also per conversation. */
  wa_sessions_notify_mute: { tier: "T1" },
  /** Only creates a pending request, with no power; the request text is built by the daemon. */
  wa_unlock_request: { tier: "T1" },
  /** Removing the bypass is a silent tightening. */
  wa_unlock_revoke: { tier: "T1" },
  wa_unlock_list: T0,
  /** Protected paths are refused earlier; the audio module restricts the rest to `<state>/media`. */
  wa_transcribe_audio: T0,
  /**
   * The effect is that of a text reply to the owner (which also goes out in a tainted run): the destination is not
   * a parameter (always the own chat) and the text is only spoken, after the secret redactor.
   */
  wa_speak: { tier: "T1", note: "fixed destination: own chat; text is only spoken" },
  // ---- watches ----
  /** Only names, owner labels, rules and outcomes: nothing from third parties. */
  wa_watch_list: T0,
  /**
   * Only opens the daemon card (candidates resolved by it); nothing becomes active without the owner's answer to
   * the card. A tainted run never proposes (T3 = denied; the route refuses too).
   */
  wa_watch_propose: { tier: "T1", condition: "untainted", otherwise: "T3" },
  /** Editing: also only opens the daemon card with the before and after; same rule. */
  wa_watch_edit: { tier: "T1", condition: "untainted", otherwise: "T3" },
  /** Pausing is a tightening. */
  wa_watch_pause: { tier: "T1" },
  /**
   * Resuming and deleting through the model. The route requires the owner's request in the chat and, in a tainted
   * turn, the watch name written by the owner; T1 without a taint condition so that this structural rule can
   * apply.
   */
  wa_watch_resume: { tier: "T1" },
  wa_watch_delete: { tier: "T1" },
  /** Session alias given by the owner; the route checks that the alias is written in the owner's message. */
  wa_sessions_alias_set: { tier: "T1" },
  /** The permission tool is never a tool the model can request. */
  wa_agent_permission: T3,

  // ---- account switcher (`cca mcp`, server `cca`) ----
  /** Measures the accounts and shows which could receive the slot: a read of local usage numbers. */
  cca_status: T0,
  cca_recommend: T0,
  /**
   * Swaps the Claude Code account of the slot. The server itself only swaps to a registered account measured now
   * in both windows with real headroom, backs up and verifies the identity, writes who asked into the journal and
   * tells the owner on every swap. Same rule as other owner-intent state changes: no extra approval when the run
   * is untainted, a card to the owner when it read third-party text.
   */
  cca_swap: { tier: "T1", condition: "untainted", otherwise: "T2" },
  cca_undo: { tier: "T1", condition: "untainted", otherwise: "T2" },

  // ---- built-in Claude Code tools ----
  Read: { tier: "T0", condition: "media_path", otherwise: "T3", note: "T2 in a delegated run" },
  Glob: { tier: "T0", condition: "media_path", otherwise: "T3", note: "T2 in a delegated run" },
  Grep: { tier: "T0", condition: "media_path", otherwise: "T3", note: "T2 in a delegated run" },
  Write: { tier: "T2", condition: "workspace_path", otherwise: "T3" },
  Edit: { tier: "T2", condition: "workspace_path", otherwise: "T3" },
  MultiEdit: { tier: "T2", condition: "workspace_path", otherwise: "T3" },
  NotebookEdit: { tier: "T2", condition: "workspace_path", otherwise: "T3" },
  Bash: T2,
  WebFetch: T2,
  WebSearch: T2,
  TodoWrite: T0,
  Task: T3,
  Agent: T3,
  Skill: T3,
};

/** Context the caller knows and the table does not: run taint, destination and paths. */
export interface TierContext {
  tainted?: boolean;
  /** The destination (`chat`) resolves to the own chat. `null`/absent = not proven. */
  selfChat?: boolean | null;
  /** Delegated run (`approve-each`): Read/Glob/Grep become T2 instead of T3. */
  delegated?: boolean;
  /** Cwd of the delegated run: Write/Edit/MultiEdit/NotebookEdit inside it ask for approval (T2) instead of T3. */
  delegatedCwd?: string | null;
}

export interface TierPolicyOptions {
  /** State directory (`~/.wa-agent`). Only `<state>/media` is readable. */
  stateDir: string;
  /** Owner home, for `~` and `$HOME`. */
  home: string;
  /** Assistant working directory: Write/Edit only inside it. */
  workspaceDir?: string;
  /**
   * Platform that adds the Linux/WSL hard denials. Absent = `macos`: the denials are exactly the macOS ones.
   * The daemon passes `platformKind()`.
   */
  platform?: PlatformKind;
}

export interface Classification {
  tier: Tier;
  /** Present when the tier is T3 because of a hard denial (reason for the auditor and for the model). */
  hardDenyReason: string | null;
  /** Explicit rule used; `null` = default T2 for an unknown tool. */
  rule: TierRule | null;
  reason: string;
}

export interface ClassifyingTierPolicy extends TierPolicy {
  classify(toolName: string, input: unknown, context?: TierContext): Classification;
}

/** Strips the `wa` and `cca` server prefixes; other MCP servers keep the full name (unknown). */
export function bareToolName(toolName: string): string {
  if (toolName.startsWith(WA_TOOL_PREFIX)) return toolName.slice(WA_TOOL_PREFIX.length);
  // The account switcher's tools are in the table under their own names (`cca_*`).
  if (toolName.startsWith(CCA_TOOL_PREFIX)) return toolName.slice(CCA_TOOL_PREFIX.length);
  return toolName;
}

// ---- hard denials --------------------------------------------------------------

const PATH_KEYS = new Set([
  "file_path",
  "filepath",
  "path",
  "notebook_path",
  "projectdir",
  "cwd",
  "directory",
  "dir",
]);
const GLOB_TOOLS = new Set(["Glob", "Grep"]);

/** Tool names outside the table that point to account or policy control: T3. */
const CONTROL_NAME =
  /logout|log_out|unlink|policy|config|setting|alias|shutdown|admin|gate|revert|permission/i;

const CMD_POS = String.raw`(?:^|[;&|(\n\`]|\$\()\s*(?:(?:env|exec|command|nohup|time|xargs|builtin|nice|sudo)\s+(?:-\S+\s+)*)*(?:\w+=\S*\s+)*(?:\S*/)?`;
const SHELL_DENY: readonly { reason: string; regex: RegExp }[] = [
  { reason: "sudo", regex: /(?:^|[\s;&|(`])sudo\b/ },
  { reason: "launchctl", regex: new RegExp(`${CMD_POS}launchctl\\b`) },
  { reason: "osascript", regex: new RegExp(`${CMD_POS}osascript\\b`) },
  { reason: "security (keychain)", regex: new RegExp(`${CMD_POS}security\\s`) },
  { reason: "wa command", regex: new RegExp(`${CMD_POS}wa(?:\\s|$)`) },
  { reason: "curl --unix-socket", regex: /\bcurl\b[^\n]*--unix-socket/ },
  { reason: "eval", regex: new RegExp(`${CMD_POS}eval\\b`) },
  { reason: "pipe to shell", regex: /\|\s*(?:\S*\/)?(?:ba|z|da)?sh\b/ },
];
/** Recursive forced `rm` in any order and grouping of flags (`-rf`, `-fr`, `-r -f`, `--recursive --force`). */
function isRecursiveForcedRm(command: string): boolean {
  for (const match of command.matchAll(/\brm\s+((?:-{1,2}[A-Za-z-]+\s+)+)/g)) {
    const flags = ` ${match[1] ?? ""}`;
    const recursive = /\s-[A-Za-z]*[rR]|--recursive/.test(flags);
    const force = /\s-[A-Za-z]*f|--force/.test(flags);
    if (recursive && force) return true;
  }
  return false;
}

/**
 * Linux hard denials, the equivalents of `launchctl` and `security`: `systemctl` and `loginctl` (services and
 * user sessions: persistence, replacing the daemon), `secret-tool` (desktop keyring), `notify-send` (a forged
 * system notification, the `osascript` counterpart).
 */
const LINUX_SHELL_DENY: readonly { reason: string; regex: RegExp }[] = [
  { reason: "systemctl", regex: new RegExp(`${CMD_POS}systemctl\\b`) },
  { reason: "loginctl", regex: new RegExp(`${CMD_POS}loginctl\\b`) },
  { reason: "secret-tool (keyring)", regex: new RegExp(`${CMD_POS}secret-tool\\b`) },
  { reason: "notify-send", regex: new RegExp(`${CMD_POS}notify-send\\b`) },
];

/** WSL interop programs run on the Windows side, outside the Linux sandbox. */
const WSL_SHELL_DENY: readonly { reason: string; regex: RegExp }[] = [
  "powershell.exe",
  "pwsh.exe",
  "cmd.exe",
  "explorer.exe",
  "wsl.exe",
  "wslview",
].map((program) => ({
  reason: `${program} (Windows interop)`,
  regex: new RegExp(`${CMD_POS}${program.replace(/\./g, "\\.")}(?![\\w.-])`, "i"),
}));

function shellDenyOf(platform: PlatformKind): readonly { reason: string; regex: RegExp }[] {
  if (platform === "wsl") return [...SHELL_DENY, ...LINUX_SHELL_DENY, ...WSL_SHELL_DENY];
  return isLinuxLike(platform) ? [...SHELL_DENY, ...LINUX_SHELL_DENY] : SHELL_DENY;
}

const SHELL_PATH_MARKERS = [".wa-agent", ".ssh", "/.claude", "~/.claude", "launchagents", "launchdaemons"];
/** Linux path markers: the user units directory and the desktop keyring. */
const LINUX_SHELL_PATH_MARKERS = [".config/systemd/user", ".local/share/keyrings"];

function expandHome(raw: string, home: string): string {
  let p = raw.trim();
  p = p.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
  return p;
}

function normalize(raw: string, opts: TierPolicyOptions): string {
  const expanded = expandHome(raw, opts.home);
  const base = opts.workspaceDir ?? "/";
  const absolute = expanded.startsWith("/") ? expanded : `${base}/${expanded}`;
  return posix.normalize(absolute);
}

function isInside(child: string, parent: string): boolean {
  const c = child.toLowerCase();
  const p = parent.toLowerCase().replace(/\/+$/, "");
  return c === p || c.startsWith(`${p}/`);
}

function mediaDir(opts: TierPolicyOptions): string {
  return posix.normalize(`${opts.stateDir}/media`);
}

/** Parts of the state the assistant may touch: `<state>/media` and its own working directory. */
function isInMedia(raw: string, opts: TierPolicyOptions): boolean {
  // `normalize` resolves `..`: `<state>/media/../auth` is no longer inside media.
  return isInside(normalize(raw, opts), mediaDir(opts));
}

function isInWorkspace(raw: string, opts: TierPolicyOptions): boolean {
  return opts.workspaceDir !== undefined && isInside(normalize(raw, opts), opts.workspaceDir);
}

/** Files that would change Claude's own behavior if the assistant wrote them into the workspace. */
const INSTRUCTION_FILES = new Set(["claude.md", ".mcp.json"]);

/** Denial reason if the path is protected; `null` otherwise. */
function protectedPathReason(raw: string, opts: TierPolicyOptions): string | null {
  const platform = opts.platform ?? "macos";
  if (raw.includes("\0")) return "path contains a NUL byte";
  const normalized = normalize(raw, opts);
  const segments = normalized.toLowerCase().split("/");
  for (const segment of segments) {
    if (segment === ".ssh" || segment === ".claude") return `protected path (${segment})`;
  }
  for (let i = 0; i < segments.length - 1; i++) {
    if (
      segments[i] === "library" &&
      (segments[i + 1] === "launchagents" || segments[i + 1] === "launchdaemons")
    )
      return "protected path (LaunchAgents)";
  }
  if (isLinuxLike(platform)) {
    if (/\/\.config\/systemd\/user(\/|$)/i.test(normalized)) return "protected path (systemd user units)";
    if (/\/\.local\/share\/keyrings(\/|$)/i.test(normalized)) return "protected path (keyring)";
  }
  const inWorkspace = isInWorkspace(raw, opts);
  if (inWorkspace && INSTRUCTION_FILES.has(segments.at(-1) ?? ""))
    return "protected path (workspace instruction file)";
  if (inWorkspace || isInMedia(raw, opts)) return null;
  if (segments.includes(".wa-agent") || isInside(normalized, opts.stateDir)) {
    return "protected path (assistant state directory)";
  }
  return null;
}

function stringFields(input: unknown, toolName: string): string[] {
  if (typeof input !== "object" || input === null) return [];
  const found: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || typeof value !== "object" || value === null) return;
    for (const [key, v] of Object.entries(value)) {
      const k = key.toLowerCase();
      if (typeof v === "string" && (PATH_KEYS.has(k) || (k === "pattern" && GLOB_TOOLS.has(toolName))))
        found.push(v);
      else if (typeof v === "object") visit(v, depth + 1);
    }
  };
  visit(input, 0);
  return found;
}

function bashDenyReason(command: string, opts: TierPolicyOptions): string | null {
  if (isRecursiveForcedRm(command)) return "forbidden shell pattern (rm -rf)";
  for (const { reason, regex } of shellDenyOf(opts.platform ?? "macos"))
    if (regex.test(command)) return `forbidden shell pattern (${reason})`;
  const lowered = command.toLowerCase();
  const stateMarker = opts.stateDir.toLowerCase();
  const mediaMarker = mediaDir(opts).toLowerCase();
  // A command that only touches `<state>/media` or the workspace is not blocked by the state marker.
  const allowedMarkers = [mediaMarker, ...(opts.workspaceDir ? [opts.workspaceDir.toLowerCase()] : [])];
  let scrubbed = lowered;
  for (const allowed of allowedMarkers) scrubbed = scrubbed.split(allowed).join("");
  const pathMarkers = isLinuxLike(opts.platform ?? "macos")
    ? [...SHELL_PATH_MARKERS, ...LINUX_SHELL_PATH_MARKERS, stateMarker]
    : [...SHELL_PATH_MARKERS, stateMarker];
  for (const marker of pathMarkers)
    if (scrubbed.includes(marker)) return `shell command touches a protected path (${marker})`;
  return null;
}

// ---- policy ---------------------------------------------------------------------

export function createTierPolicy(opts: TierPolicyOptions): ClassifyingTierPolicy {
  function hardDenyOf(toolName: string, input: unknown): string | null {
    const name = bareToolName(toolName);
    if (name === "wa_agent_permission") return "the permission tool cannot be requested as a tool";
    for (const value of stringFields(input, name)) {
      const reason = protectedPathReason(value, opts);
      if (reason) return reason;
    }
    if (name === "Bash" && typeof input === "object" && input !== null) {
      const command = (input as { command?: unknown }).command;
      if (typeof command === "string") return bashDenyReason(command, opts);
      return "Bash call without a command string";
    }
    if (!(name in TIER_TABLE) && CONTROL_NAME.test(name))
      return "control-plane tool is never available to the assistant";
    return null;
  }

  function conditionHolds(condition: TierCondition, name: string, input: unknown, ctx: TierContext): boolean {
    switch (condition) {
      case "self_chat":
        return ctx.tainted !== true && ctx.selfChat === true;
      case "untainted":
        return ctx.tainted !== true;
      case "media_path": {
        const paths = stringFields(input, name);
        return paths.length > 0 && paths.every((p) => isInMedia(p, opts));
      }
      case "workspace_path": {
        if (!opts.workspaceDir) return true;
        const paths = stringFields(input, name);
        return (
          paths.length > 0 && paths.every((p) => isInside(normalize(p, opts), opts.workspaceDir as string))
        );
      }
    }
  }

  return {
    hardDeny: hardDenyOf,

    /** Without context: the conservative tier (unproven conditions fall to `otherwise`). */
    tierOf(toolName, input) {
      return this.classify(toolName, input).tier;
    },

    classify(toolName, input, context = {}) {
      const name = bareToolName(toolName);
      const denied = hardDenyOf(toolName, input);
      if (denied)
        return { tier: "T3", hardDenyReason: denied, rule: TIER_TABLE[name] ?? null, reason: denied };
      const rule = TIER_TABLE[name];
      if (!rule)
        return { tier: "T2", hardDenyReason: null, rule: null, reason: "unknown tool defaults to T2" };
      if (!rule.condition) return { tier: rule.tier, hardDenyReason: null, rule, reason: "explicit rule" };
      if (conditionHolds(rule.condition, name, input, context))
        return { tier: rule.tier, hardDenyReason: null, rule, reason: `condition ${rule.condition} holds` };
      let otherwise: Tier = rule.otherwise ?? "T2";
      // Delegated run: a built-in read outside media asks for approval instead of being denied.
      if (context.delegated && (name === "Read" || name === "Glob" || name === "Grep")) otherwise = "T2";
      // A delegated run edits in its own session cwd: owner approval, not denial (the workspace belongs to the assistant).
      if (
        context.delegated &&
        context.delegatedCwd &&
        rule.condition === "workspace_path" &&
        stringFields(input, name).length > 0 &&
        stringFields(input, name).every((p) => isInside(normalize(p, opts), context.delegatedCwd as string))
      )
        otherwise = "T2";
      return {
        tier: otherwise,
        hardDenyReason: null,
        rule,
        reason: `condition ${rule.condition} not met`,
      };
    },
  };
}
