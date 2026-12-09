/**
 * Install plan of the inbox hook (`wa inbox install-hook --scope project|user --dry-run`). Pure functions: they take
 * the current settings.json content (or `null`) and return the resulting JSON and the list of changes. No file is read
 * or written here; whoever applies it is the integrator, after review.
 */
export const INBOX_HOOK_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop"] as const;
export const INBOX_HOOK_MARKER = "wa-inbox-hook";
/**
 * Hook timeout in Claude Code, in seconds. It normally takes under 0.1 s; the slack covers a Mac short on memory (with
 * 5 s, notes arrived as a doorbell without text because the hook exceeded the timeout).
 */
export const INBOX_HOOK_TIMEOUT_SEC = 15;

export type InstallScope = "project" | "user";

export interface InstallHookInput {
  scope: InstallScope;
  /** Path of the already-built `hook-cli.js`. */
  hookScriptPath: string;
  spoolDir: string;
  keyPath: string;
  /** Node executable; the caller passes an absolute path (`resolveHookNodePath`). Defaults to `node`. */
  nodePath?: string;
}

export interface HookCommand {
  type: "command";
  command: string;
  timeout: number;
}
export interface HookMatcherEntry {
  matcher?: string;
  hooks: HookCommand[];
}
export type SettingsJson = { hooks?: Record<string, HookMatcherEntry[]> } & Record<string, unknown>;

export interface InstallPlan {
  /** Relative path of the target file (the integrator resolves it against the project root or `~`). */
  target: string;
  merged: SettingsJson;
  changes: { event: string; action: "add" | "replace" | "keep" }[];
}

const quote = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;

/**
 * Hook command line (format ": wa-inbox-hook; node ...", safe against an appended heredoc). There is no `--ttl-ms`: the
 * validity comes from `hook-policy.json`, which the daemon writes from the configuration; an old line with `--ttl-ms`
 * is replaced by this one on the next install.
 */
export function buildHookCommand(input: InstallHookInput): string {
  const parts = [
    input.nodePath ?? "node",
    quote(input.hookScriptPath),
    "--spool",
    quote(input.spoolDir),
    "--key",
    quote(input.keyPath),
  ];
  // The marker goes as a null command at the start, never as a trailing comment: Cursor builds
  // "<line> <<'CURSOR_HOOK_EOF'" and a trailing "#" would comment out the heredoc, making the shell execute the event JSON.
  return `: ${INBOX_HOOK_MARKER}; ${parts.join(" ")}`;
}

export function planInstallHook(current: SettingsJson | null, input: InstallHookInput): InstallPlan {
  const merged: SettingsJson = structuredClone(current ?? {});
  const hooks: Record<string, HookMatcherEntry[]> = merged.hooks ?? {};
  merged.hooks = hooks;
  const command = buildHookCommand(input);
  const changes: InstallPlan["changes"] = [];
  for (const event of INBOX_HOOK_EVENTS) {
    const entries: HookMatcherEntry[] = hooks[event] ?? [];
    const existing = entries.flatMap((e) => e.hooks).filter((h) => h.command?.includes(INBOX_HOOK_MARKER));
    if (
      existing.length === 1 &&
      existing[0]?.command === command &&
      existing[0]?.timeout === INBOX_HOOK_TIMEOUT_SEC
    ) {
      changes.push({ event, action: "keep" });
      continue;
    }
    // Removes only our own entries (by the marker); the owner's stay as they are.
    const kept = entries
      .map((e) => ({ ...e, hooks: e.hooks.filter((h) => !h.command?.includes(INBOX_HOOK_MARKER)) }))
      .filter((e) => e.hooks.length > 0);
    kept.push({ matcher: "", hooks: [{ type: "command", command, timeout: INBOX_HOOK_TIMEOUT_SEC }] });
    hooks[event] = kept;
    changes.push({ event, action: existing.length > 0 ? "replace" : "add" });
  }
  return {
    target: input.scope === "project" ? ".claude/settings.json" : "~/.claude/settings.json",
    merged,
    changes,
  };
}

/** Reverse plan (`uninstall`): removes only the marked entries. */
export function planUninstallHook(current: SettingsJson): SettingsJson {
  const merged: SettingsJson = structuredClone(current);
  for (const event of INBOX_HOOK_EVENTS) {
    const entries = merged.hooks?.[event];
    if (!entries || !merged.hooks) continue;
    const kept = entries
      .map((e) => ({ ...e, hooks: e.hooks.filter((h) => !h.command?.includes(INBOX_HOOK_MARKER)) }))
      .filter((e) => e.hooks.length > 0);
    if (kept.length > 0) merged.hooks[event] = kept;
    else delete merged.hooks[event];
  }
  return merged;
}
