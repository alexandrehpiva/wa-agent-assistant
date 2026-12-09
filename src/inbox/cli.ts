/**
 * `wa inbox install-hook|uninstall-hook`: applies the plan from `install-plan.ts` to Claude Code's `settings.json`.
 * By default it only SHOWS (changes and the resulting JSON). It writes only without `--dry-run` AND with an explicit
 * `--yes`, and always keeps the previous copy in `settings.json.wa-inbox.bak`. It never touches any other key of the
 * file.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import { renderTable, stripControl } from "../cli/render.js";
import { extractHome } from "../cli/terminal-input.js";
import { SESSION_ID_RE } from "../core/session-id.js";
import { WaError } from "../core/types.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import {
  type InstallPlan,
  type InstallScope,
  planInstallHook,
  planUninstallHook,
  type SettingsJson,
} from "./install-plan.js";
import type { InboxResendResult, RejectedListItem } from "./module.js";
import { resolveHookNodePath } from "./node-path.js";

export interface InstallCommandInput {
  scope: InstallScope;
  uninstall: boolean;
  dryRun: boolean;
  yes: boolean;
  /** Project root (`project` scope) and the user's HOME (`user` scope). */
  projectDir: string;
  userHome: string;
  spoolDir: string;
  keyPath: string;
  hookScriptPath: string;
  /** Absolute node of the hook (`resolveHookNodePath`); without it, a bare `node`. */
  nodePath?: string;
}

export interface InstallCommandResult {
  target: string;
  changes: InstallPlan["changes"] | { event: string; action: "remove" }[];
  merged: SettingsJson;
  written: boolean;
  /** What is missing to write (`--yes`), or why it did not write. */
  note: string;
}

function targetFile(input: InstallCommandInput): string {
  return input.scope === "project"
    ? join(input.projectDir, ".claude", "settings.json")
    : join(input.userHome, ".claude", "settings.json");
}

function readSettings(file: string): SettingsJson | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new UsageError(`${file} is not valid JSON; fix it by hand first (nothing was changed).`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(`${file} is not a JSON object (nothing was changed).`);
  }
  return parsed as SettingsJson;
}

export function runInstallCommand(input: InstallCommandInput): InstallCommandResult {
  const file = targetFile(input);
  const current = readSettings(file);
  let merged: SettingsJson;
  let changes: InstallCommandResult["changes"];
  if (input.uninstall) {
    if (current === null) {
      return {
        target: file,
        changes: [],
        merged: {},
        written: false,
        note: "no settings file; nothing to remove",
      };
    }
    merged = planUninstallHook(current);
    changes = Object.keys(current.hooks ?? {})
      .filter((event) => JSON.stringify(current.hooks?.[event]) !== JSON.stringify(merged.hooks?.[event]))
      .map((event) => ({ event, action: "remove" as const }));
  } else {
    const plan = planInstallHook(current, {
      scope: input.scope,
      hookScriptPath: input.hookScriptPath,
      spoolDir: input.spoolDir,
      keyPath: input.keyPath,
      ...(input.nodePath ? { nodePath: input.nodePath } : {}),
    });
    merged = plan.merged;
    changes = plan.changes;
  }
  const nothingToDo = changes.every((c) => c.action === "keep");
  if (input.dryRun)
    return { target: file, changes, merged, written: false, note: "dry run: nothing written" };
  if (!input.yes) {
    return { target: file, changes, merged, written: false, note: "not written: add --yes to apply" };
  }
  if (nothingToDo) return { target: file, changes, merged, written: false, note: "already up to date" };
  mkdirSync(dirname(file), { recursive: true });
  if (current !== null)
    writeFileSync(`${file}.wa-inbox.bak`, JSON.stringify(current, null, 2), { mode: 0o600 });
  const tmp = `${file}.wa-inbox.tmp`;
  writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  if (existsSync(file)) chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return { target: file, changes, merged, written: true, note: "written" };
}

function render(result: InstallCommandResult): string {
  const lines = [`target: ${result.target}`];
  for (const c of result.changes) lines.push(`  ${c.action.padEnd(8)} ${c.event}`);
  if (result.changes.length === 0) lines.push("  (no changes)");
  lines.push("", JSON.stringify(result.merged, null, 2), "", result.note);
  return lines.join("\n");
}

interface ModuleCaller {
  callModule<T>(method: string, input: unknown): Promise<T>;
}

async function callRoute<T>(ctx: CliContext, method: string, input: unknown): Promise<T> {
  const api = (await ctx.api()) as unknown as Partial<ModuleCaller>;
  if (typeof api.callModule !== "function") {
    throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
  }
  return api.callModule<T>(method, input);
}

function rejectedTable(items: RejectedListItem[]): string {
  if (items.length === 0) return "(no rejected notes)";
  return renderTable(items, [
    { header: "id", value: (r) => r.id },
    { header: "session", value: (r) => stripControl(r.sessionName), max: 40 },
    { header: "written", value: (r) => r.createdAt },
    { header: "reason", value: (r) => r.reason },
    { header: "resend", value: (r) => (r.resent ? "done" : r.resendable ? "yes" : "no") },
  ]);
}

export function registerInboxCli(program: Command, ctx: CliContext): void {
  const inbox = program
    .command("inbox")
    .description("Let the assistant hand your WhatsApp messages to a Claude Code session (hook)");
  inbox.addHelpText(
    "after",
    `
The hook is a small node script the Claude Code session runs; it only reads messages the daemon signed.
Both commands print the plan first. Nothing is written unless you pass --yes and not --dry-run.

Examples:
  $ wa inbox install-hook --scope project --dry-run
  $ wa inbox install-hook --scope user --yes
  $ wa inbox uninstall-hook --scope project --yes
  $ wa inbox rejected
  $ wa inbox resend 1a2b3c4d`,
  );

  // List of closed sessions the daemon may open in VS Code to read a note. Growing it asks for the code.
  const open = inbox
    .command("open")
    .description("Closed sessions the assistant may open in VS Code to read a note (adding asks the code)");
  open.addHelpText(
    "after",
    `
A session on this list that is closed when a note arrives is opened in VS Code (vscode://anthropic.claude-code/open,
which also starts VS Code) and then rung. If it does not come up in time, it runs without a window
(assistant.inbox.openFallbackResume). "*" means every session.

Examples:
  $ wa inbox open list
  $ wa inbox open add 1a2b3c4d
  $ wa inbox open remove 1a2b3c4d`,
  );
  const currentOpenList = async (): Promise<string[]> => {
    const cfg = await callRoute<{ inbox?: { openSessions?: string[] } }>(ctx, "agentConfig", {});
    return cfg.inbox?.openSessions ?? [];
  };
  const showOpenList = (list: string[]): string =>
    list.length === 0
      ? "(no session: only open sessions are woken)"
      : list
          .map((id) => (id === "*" ? "* (every session)" : `${id}  ${sessionTitle(id) ?? ""}`.trim()))
          .join("\n");
  ctx.action(open.command("list").description("Show the list"), async (call) => {
    const list = await currentOpenList();
    await ctx.emit(call, { openSessions: list }, () => showOpenList(list));
  });
  for (const [name, adding] of [
    ["add", true],
    ["remove", false],
  ] as const) {
    ctx.action(
      open
        .command(name)
        .description(adding ? "Add sessions (asks the authenticator code)" : "Remove sessions")
        .argument("<sessions...>", 'session ids, their first 8+ characters, or "*"'),
      async (call) => {
        const refs = call.args.map((ref) => resolveSessionId(String(ref)));
        const current = await currentOpenList();
        const next = adding
          ? [...new Set([...current, ...refs])]
          : current.filter((entry) => !refs.includes(entry.toLowerCase()));
        const out = await callRoute<{ openSessions: string[] }>(ctx, "inboxOpenUpdate", {
          openSessions: next,
        });
        await ctx.emit(call, out, () => `Open list now:\n${showOpenList(out.openSessions)}`);
      },
    );
  }

  // Rejected notes (expired or refused by the hook). Facts only, never the text.
  ctx.action(
    inbox.command("rejected").description("List the notes that expired or that a session's hook refused"),
    async (call) => {
      const out = await callRoute<{ items: RejectedListItem[] }>(ctx, "inboxRejectedList", {});
      await ctx.emit(call, out, () => rejectedTable(out.items));
    },
  );
  ctx.action(
    inbox
      .command("resend")
      .description(
        "Send a rejected note again, signed anew, to its session (owner only: asks the authenticator code)",
      )
      .argument("<id>", "note id, or its first 8+ characters (see wa inbox rejected)"),
    async (call) => {
      const ref = String(call.args[0] ?? "").trim();
      if (ref === "" || ref === "undefined")
        throw new UsageError("Give the note id (see wa inbox rejected).");
      const out = await callRoute<InboxResendResult>(ctx, "inboxResend", { ref });
      await ctx.emit(call, out, () =>
        out.ok
          ? `Resent as ${out.id} to "${stripControl(out.sessionName)}" (originally written ${out.originalCreatedAt}). ${out.deliveryNote}`
          : `Not resent (${out.reason}): ${out.message}`,
      );
    },
  );

  for (const [name, uninstall] of [
    ["install-hook", false],
    ["uninstall-hook", true],
  ] as const) {
    const command = inbox
      .command(name)
      .description(
        uninstall
          ? "Remove the inbox hook entries from settings.json"
          : "Add the inbox hook to settings.json",
      )
      .requiredOption(
        "--scope <scope>",
        "project (./.claude/settings.json) or user (~/.claude/settings.json)",
      )
      .option("--dry-run", "show the plan and write nothing")
      .option("--yes", "apply the change (required to write)");
    ctx.action(command, async (call) => {
      const scope = String(call.opts.scope);
      if (scope !== "project" && scope !== "user")
        throw new UsageError('--scope must be "project" or "user".');
      const paths = resolveDaemonPaths({ homeDir: extractHome(process.argv) });
      const result = runInstallCommand({
        scope,
        uninstall,
        dryRun: Boolean(call.opts.dryRun),
        yes: Boolean(call.opts.yes),
        projectDir: process.cwd(),
        userHome: homedir(),
        spoolDir: join(paths.stateDir, "inbox"),
        keyPath: join(paths.stateDir, "inbox.key"),
        hookScriptPath: fileURLToPath(new URL("./hook-cli.js", import.meta.url)),
        nodePath: resolveHookNodePath(),
      });
      await ctx.emit(call, result, () => render(result));
    });
  }
}

/** Claude Code transcript folders (`~/.claude/projects/<folder>/<id>.jsonl`). */
function transcriptIds(): string[] {
  const root = join(homedir(), ".claude", "projects");
  const ids: string[] = [];
  try {
    for (const dir of readdirSync(root)) {
      try {
        for (const file of readdirSync(join(root, dir)))
          if (file.endsWith(".jsonl")) ids.push(file.slice(0, -6).toLowerCase());
      } catch {
        // unreadable folder: ignore
      }
    }
  } catch {
    // no ~/.claude/projects
  }
  return ids;
}

/** Full id from the id, from a unique prefix of 8+ characters, or `*`. */
export function resolveSessionId(ref: string, known: string[] = transcriptIds()): string {
  const value = ref.trim().toLowerCase();
  if (value === "*" || SESSION_ID_RE.test(value)) return value;
  if (!/^[0-9a-f-]{8,35}$/.test(value))
    throw new UsageError(
      `"${stripControl(ref)}" is not a session id.`,
      "Use the id or its first 8+ characters.",
    );
  const matches = [...new Set(known.filter((id) => id.startsWith(value)))];
  if (matches.length === 1) return matches[0] as string;
  throw new UsageError(
    matches.length === 0
      ? `No session starts with "${value}".`
      : `"${value}" matches ${matches.length} sessions.`,
    "Use the full session id.",
  );
}

/** Session title (the last `custom-title` or `ai-title` of the transcript), for display only. */
function sessionTitle(id: string): string | null {
  const root = join(homedir(), ".claude", "projects");
  try {
    for (const dir of readdirSync(root)) {
      const file = join(root, dir, `${id}.jsonl`);
      if (!existsSync(file)) continue;
      let title: string | null = null;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.includes("-title")) continue;
        try {
          const entry = JSON.parse(line) as { type?: string; customTitle?: string; aiTitle?: string };
          if (entry.type === "custom-title" && entry.customTitle) title = entry.customTitle;
          else if (entry.type === "ai-title" && entry.aiTitle && title === null) title = entry.aiTitle;
        } catch {
          // broken line
        }
      }
      return title ? stripControl(title).slice(0, 80) : null;
    }
  } catch {
    // no ~/.claude/projects
  }
  return null;
}
