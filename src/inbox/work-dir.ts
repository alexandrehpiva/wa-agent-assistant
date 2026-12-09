/**
 * Working directory of the sessions the assistant creates for the owner.
 *
 * A session created for work without a project used to run in the assistant's own working directory: the catalog
 * classified it as an assistant run (hidden), and it had neither the inbox hook nor the doorbell. It now runs in
 * `assistant.sessions.workDir`. When the key is `null`, the default `<state>/work-sessions` applies; that directory
 * belongs to the daemon, which creates it (0700) and writes the inbox hook into the project's
 * `.claude/settings.json`. A directory configured by the owner is never written by the daemon; its hook is the
 * owner's to install (`wa inbox install-hook --scope project`).
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { INBOX_HOOK_MARKER, planInstallHook, type SettingsJson } from "./install-plan.js";

export interface WorkDirHook {
  hookScriptPath: string;
  spoolDir: string;
  keyPath: string;
  nodePath?: string;
}

export interface PrepareWorkDirInput {
  dir: string;
  /** `true` only for the daemon's default directory; a directory configured by the owner is left untouched. */
  ownedByDaemon: boolean;
  /** Inbox hook to install in the daemon's directory; `null` = inbox disabled (nothing to install). */
  hook: WorkDirHook | null;
}

/** What the preparation did (for the log and the tests). */
export interface PrepareWorkDirResult {
  created: boolean;
  hookInstalled: boolean;
}

/**
 * Ensures the daemon's directory and the inbox hook in it. For the owner's directory it does nothing (its existence is
 * checked by the write scope, which rejects a missing directory).
 */
export async function prepareWorkDir(input: PrepareWorkDirInput): Promise<PrepareWorkDirResult> {
  if (!input.ownedByDaemon) return { created: false, hookInstalled: false };
  // `recursive` returns the first directory created, or `undefined` when the directory already existed.
  const created = (await mkdir(input.dir, { recursive: true, mode: 0o700 })) !== undefined;
  if (!input.hook) return { created, hookInstalled: false };
  const file = path.join(input.dir, ".claude", "settings.json");
  let current: SettingsJson | null = null;
  try {
    const raw = await readFile(file, "utf8");
    if (raw.includes(INBOX_HOOK_MARKER)) return { created, hookInstalled: false };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      current = parsed as SettingsJson;
  } catch {
    current = null;
  }
  const plan = planInstallHook(current, {
    scope: "project",
    hookScriptPath: input.hook.hookScriptPath,
    spoolDir: input.hook.spoolDir,
    keyPath: input.hook.keyPath,
    ...(input.hook.nodePath ? { nodePath: input.hook.nodePath } : {}),
  });
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.wa-inbox.tmp`;
  await writeFile(tmp, `${JSON.stringify(plan.merged, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  return { created, hookInstalled: true };
}
