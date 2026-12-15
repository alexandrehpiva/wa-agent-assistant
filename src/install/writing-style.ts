/**
 * Installs the `wa-writing-style` skill next to the product: copies `skills/wa-writing-style/` into the Claude Code
 * skills folder and adds one `PreToolUse` hook to the user `settings.json` that reminds the agent how to write right
 * before a WhatsApp send. Idempotent. It only ever touches its own files and its own hook entry (found by the marker),
 * and never the `learned/` folder (the owner's corrections), so an update keeps what was learned.
 */
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../i18n/index.js";
import type { HookMatcherEntry, SettingsJson } from "../inbox/install-plan.js";
import type { PlanStep } from "./installer.js";

export const WRITING_STYLE_SKILL = "wa-writing-style";
export const WRITING_STYLE_HOOK_MARKER = "wa-writing-style-hook";
/** Tools and commands the hook looks at; the script filters again, so a wide `Bash` matcher costs one quick exit. */
export const WRITING_STYLE_MATCHER =
  "Bash|mcp__.*__(wa_send_text|wa_send_media|wa_send_poll|wa_edit_message|wa_create_draft|wa_agent_notify)";
export const WRITING_STYLE_HOOK_TIMEOUT_SEC = 10;
/** Folders inside the skill that belong to the owner and are never copied, overwritten or removed. */
const OWNER_FOLDERS = new Set(["learned", ".state", "node_modules"]);

export interface WritingStyleEnv {
  /** `<package>/skills/wa-writing-style` (the source of the files). */
  sourceDir: string;
  /** The Claude Code configuration folder (`~/.claude`, or `$CLAUDE_CONFIG_DIR`). */
  claudeDir: string;
  /** Absolute path of `node` for the hook command. */
  nodePath: string;
}

export interface WritingStyleReport {
  actions: string[];
  warnings: string[];
}

/** `<package>/skills/wa-writing-style`, found from this file (`src/install` and `dist/install` are both two levels deep). */
export function defaultWritingStyleSource(): string {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return join(root, "skills", WRITING_STYLE_SKILL);
}

const quote = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;

/** Hook line. It does nothing, and succeeds, when the skill file is gone; the marker is a null command at the start. */
export function buildWritingStyleHookCommand(skillDir: string, nodePath: string): string {
  const script = join(skillDir, "scripts", "style.mjs");
  return `: ${WRITING_STYLE_HOOK_MARKER}; f=${quote(script)}; [ -f "$f" ] && ${quote(nodePath)} "$f" hook || true`;
}

export type HookChange = "add" | "replace" | "keep";

/** Pure: puts the hook in a settings object, replacing only a previous entry of its own. */
export function planWritingStyleHook(
  current: SettingsJson | null,
  command: string,
): { merged: SettingsJson; change: HookChange } {
  const merged: SettingsJson = structuredClone(current ?? {});
  const hooks = merged.hooks ?? {};
  merged.hooks = hooks;
  const entries: HookMatcherEntry[] = hooks.PreToolUse ?? [];
  const own = entries.flatMap((e) => e.hooks.map((h) => ({ e, h }))).filter(({ h }) => isOwn(h.command));
  const only = own[0];
  if (
    own.length === 1 &&
    only?.e.matcher === WRITING_STYLE_MATCHER &&
    only.h.command === command &&
    only.h.timeout === WRITING_STYLE_HOOK_TIMEOUT_SEC
  ) {
    return { merged, change: "keep" };
  }
  const kept = entries
    .map((e) => ({ ...e, hooks: e.hooks.filter((h) => !isOwn(h.command)) }))
    .filter((e) => e.hooks.length > 0);
  kept.push({
    matcher: WRITING_STYLE_MATCHER,
    hooks: [{ type: "command", command, timeout: WRITING_STYLE_HOOK_TIMEOUT_SEC }],
  });
  hooks.PreToolUse = kept;
  return { merged, change: own.length > 0 ? "replace" : "add" };
}

/** Pure: removes only the entries with the marker. */
export function planRemoveWritingStyleHook(current: SettingsJson): SettingsJson {
  const merged: SettingsJson = structuredClone(current);
  const entries = merged.hooks?.PreToolUse;
  if (!entries || !merged.hooks) return merged;
  const kept = entries
    .map((e) => ({ ...e, hooks: e.hooks.filter((h) => !isOwn(h.command)) }))
    .filter((e) => e.hooks.length > 0);
  if (kept.length > 0) merged.hooks.PreToolUse = kept;
  else delete merged.hooks.PreToolUse;
  if (Object.keys(merged.hooks).length === 0) delete merged.hooks;
  return merged;
}

const isOwn = (command: string | undefined): boolean => command?.includes(WRITING_STYLE_HOOK_MARKER) === true;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function isSymlink(path: string): Promise<boolean> {
  return lstat(path).then(
    (s) => s.isSymbolicLink(),
    () => false,
  );
}

/** Copies the managed files, writing only what differs. Returns how many files changed. */
async function syncDir(source: string, dest: string, top = true): Promise<number> {
  await mkdir(dest, { recursive: true });
  let changed = 0;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (top && OWNER_FOLDERS.has(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) changed += await syncDir(from, to, false);
    else if (entry.isFile()) {
      const next = await readFile(from);
      const prev = await readFile(to).catch(() => null);
      if (prev === null || !prev.equals(next)) {
        await cp(from, to, { force: true });
        changed++;
      }
    }
  }
  return changed;
}

async function ensureLearnedFolder(dest: string): Promise<void> {
  const learned = join(dest, "learned");
  await mkdir(join(learned, "entries"), { recursive: true, mode: 0o700 });
  const ignore = join(learned, ".gitignore");
  // The base ignores itself, so nothing in it can be staged even if the skills folder sits inside a repository.
  if (!(await exists(ignore))) await writeFile(ignore, "*\n", { mode: 0o600 });
}

async function readSettings(file: string): Promise<{ value: SettingsJson | null; invalid: boolean }> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return { value: null, invalid: false };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return { value: parsed as SettingsJson, invalid: false };
    return { value: null, invalid: true };
  } catch {
    return { value: null, invalid: true };
  }
}

async function writeSettings(file: string, value: SettingsJson): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const backup = `${file}.bak-wa-style`;
  if ((await exists(file)) && !(await exists(backup))) await cp(file, backup);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Steps shown by `wa install --dry-run`. */
export function planWritingStyle(env: WritingStyleEnv): PlanStep[] {
  return [
    {
      description: t("installOps.writingStyle.planCopy", {
        name: WRITING_STYLE_SKILL,
        dir: join(env.claudeDir, "skills", WRITING_STYLE_SKILL),
      }),
    },
    { description: t("installOps.writingStyle.planHook", { file: join(env.claudeDir, "settings.json") }) },
  ];
}

export async function installWritingStyle(env: WritingStyleEnv): Promise<WritingStyleReport> {
  const report: WritingStyleReport = { actions: [], warnings: [] };
  const dest = join(env.claudeDir, "skills", WRITING_STYLE_SKILL);
  if (!(await exists(join(env.sourceDir, "SKILL.md")))) {
    report.warnings.push(t("installOps.writingStyle.sourceMissing", { dir: env.sourceDir }));
    return report;
  }
  if (await isSymlink(dest)) {
    // Managed elsewhere (a linked checkout): its files are the owner's to update; the hook still points at it.
    report.warnings.push(t("installOps.writingStyle.skillIsSymlink", { dir: dest }));
  } else {
    const changed = await syncDir(env.sourceDir, dest);
    await ensureLearnedFolder(dest);
    report.actions.push(
      changed > 0
        ? t("installOps.writingStyle.skillInstalled", { name: WRITING_STYLE_SKILL, dir: dest })
        : t("installOps.writingStyle.skillUpToDate", { name: WRITING_STYLE_SKILL }),
    );
  }
  const file = join(env.claudeDir, "settings.json");
  const settings = await readSettings(file);
  if (settings.invalid) {
    report.warnings.push(t("installOps.writingStyle.settingsInvalid", { file }));
    return report;
  }
  const { merged, change } = planWritingStyleHook(
    settings.value,
    buildWritingStyleHookCommand(dest, env.nodePath),
  );
  if (change === "keep") {
    report.actions.push(t("installOps.writingStyle.hookUpToDate"));
    return report;
  }
  await writeSettings(file, merged);
  report.actions.push(
    t(change === "add" ? "installOps.writingStyle.hookAdded" : "installOps.writingStyle.hookReplaced", {
      file,
    }),
  );
  return report;
}

/** Removes the hook and the managed skill files; the `learned/` folder stays. */
export async function uninstallWritingStyle(env: Pick<WritingStyleEnv, "claudeDir">): Promise<string[]> {
  const actions: string[] = [];
  const file = join(env.claudeDir, "settings.json");
  const settings = await readSettings(file);
  if (
    settings.value &&
    JSON.stringify(planRemoveWritingStyleHook(settings.value)) !== JSON.stringify(settings.value)
  ) {
    await writeSettings(file, planRemoveWritingStyleHook(settings.value));
    actions.push(t("installOps.writingStyle.hookRemoved", { file }));
  }
  const dest = join(env.claudeDir, "skills", WRITING_STYLE_SKILL);
  if (!(await isSymlink(dest)) && (await exists(dest))) {
    for (const entry of await readdir(dest)) {
      if (OWNER_FOLDERS.has(entry)) continue;
      await rm(join(dest, entry), { recursive: true, force: true });
    }
    actions.push(t("installOps.writingStyle.skillFilesRemoved", { dir: dest }));
  }
  return actions;
}
