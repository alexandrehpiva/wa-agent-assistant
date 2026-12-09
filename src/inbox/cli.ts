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
import { t } from "../i18n/index.js";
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
    throw new UsageError(t("inboxUnlock.cli.notValidJson", { file }));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(t("inboxUnlock.cli.notJsonObject", { file }));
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
        note: t("inboxUnlock.cli.noSettingsFile"),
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
    return { target: file, changes, merged, written: false, note: t("inboxUnlock.cli.dryRunNothingWritten") };
  if (!input.yes) {
    return { target: file, changes, merged, written: false, note: t("inboxUnlock.cli.notWrittenAddYes") };
  }
  if (nothingToDo)
    return { target: file, changes, merged, written: false, note: t("inboxUnlock.cli.alreadyUpToDate") };
  mkdirSync(dirname(file), { recursive: true });
  if (current !== null)
    writeFileSync(`${file}.wa-inbox.bak`, JSON.stringify(current, null, 2), { mode: 0o600 });
  const tmp = `${file}.wa-inbox.tmp`;
  writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  if (existsSync(file)) chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return { target: file, changes, merged, written: true, note: t("inboxUnlock.cli.written") };
}

function render(result: InstallCommandResult): string {
  const lines = [t("inboxUnlock.cli.targetLine", { target: result.target })];
  for (const c of result.changes) lines.push(`  ${c.action.padEnd(8)} ${c.event}`);
  if (result.changes.length === 0) lines.push(`  ${t("inboxUnlock.cli.noChanges")}`);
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
  if (items.length === 0) return t("inboxUnlock.cli.noRejectedNotes");
  return renderTable(items, [
    { header: "id", value: (r) => r.id },
    { header: t("inboxUnlock.cli.headers.session"), value: (r) => stripControl(r.sessionName), max: 40 },
    { header: t("inboxUnlock.cli.headers.written"), value: (r) => r.createdAt },
    { header: t("inboxUnlock.cli.headers.reason"), value: (r) => r.reason },
    {
      header: t("inboxUnlock.cli.headers.resend"),
      value: (r) =>
        r.resent
          ? t("inboxUnlock.cli.values.done")
          : r.resendable
            ? t("inboxUnlock.cli.values.yes")
            : t("inboxUnlock.cli.values.no"),
    },
  ]);
}

export function registerInboxCli(program: Command, ctx: CliContext): void {
  const inbox = program.command("inbox").description(t("inboxUnlock.cli.inboxDescription"));
  inbox.addHelpText("after", t("inboxUnlock.cli.inboxHelp"));

  // List of closed sessions the daemon may open in VS Code to read a note. Growing it asks for the code.
  const open = inbox.command("open").description(t("inboxUnlock.cli.openDescription"));
  open.addHelpText("after", t("inboxUnlock.cli.openHelp"));
  const currentOpenList = async (): Promise<string[]> => {
    const cfg = await callRoute<{ inbox?: { openSessions?: string[] } }>(ctx, "agentConfig", {});
    return cfg.inbox?.openSessions ?? [];
  };
  const showOpenList = (list: string[]): string =>
    list.length === 0
      ? t("inboxUnlock.cli.noOpenSessions")
      : list
          .map((id) =>
            id === "*" ? t("inboxUnlock.cli.everySession") : `${id}  ${sessionTitle(id) ?? ""}`.trim(),
          )
          .join("\n");
  ctx.action(open.command("list").description(t("inboxUnlock.cli.showList")), async (call) => {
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
        .description(adding ? t("inboxUnlock.cli.addSessions") : t("inboxUnlock.cli.removeSessions"))
        .argument("<sessions...>", t("inboxUnlock.cli.sessionsArgument")),
      async (call) => {
        const refs = call.args.map((ref) => resolveSessionId(String(ref)));
        const current = await currentOpenList();
        const next = adding
          ? [...new Set([...current, ...refs])]
          : current.filter((entry) => !refs.includes(entry.toLowerCase()));
        const out = await callRoute<{ openSessions: string[] }>(ctx, "inboxOpenUpdate", {
          openSessions: next,
        });
        await ctx.emit(
          call,
          out,
          () => `${t("inboxUnlock.cli.openListNow")}\n${showOpenList(out.openSessions)}`,
        );
      },
    );
  }

  // Rejected notes (expired or refused by the hook). Facts only, never the text.
  ctx.action(
    inbox.command("rejected").description(t("inboxUnlock.cli.rejectedDescription")),
    async (call) => {
      const out = await callRoute<{ items: RejectedListItem[] }>(ctx, "inboxRejectedList", {});
      await ctx.emit(call, out, () => rejectedTable(out.items));
    },
  );
  ctx.action(
    inbox
      .command("resend")
      .description(t("inboxUnlock.cli.resendDescription"))
      .argument("<id>", t("inboxUnlock.cli.resendIdArgument")),
    async (call) => {
      const ref = String(call.args[0] ?? "").trim();
      if (ref === "" || ref === "undefined") throw new UsageError(t("inboxUnlock.cli.giveNoteId"));
      const out = await callRoute<InboxResendResult>(ctx, "inboxResend", { ref });
      await ctx.emit(call, out, () =>
        out.ok
          ? t("inboxUnlock.cli.resent", {
              id: out.id,
              session: stripControl(out.sessionName),
              at: out.originalCreatedAt,
              note: out.deliveryNote,
            })
          : t("inboxUnlock.cli.notResent", { reason: out.reason, message: out.message }),
      );
    },
  );

  for (const [name, uninstall] of [
    ["install-hook", false],
    ["uninstall-hook", true],
  ] as const) {
    const command = inbox
      .command(name)
      .description(uninstall ? t("inboxUnlock.cli.removeHook") : t("inboxUnlock.cli.addHook"))
      .requiredOption("--scope <scope>", t("inboxUnlock.cli.scopeOption"))
      .option("--dry-run", t("inboxUnlock.cli.dryRunOption"))
      .option("--yes", t("inboxUnlock.cli.yesOption"));
    ctx.action(command, async (call) => {
      const scope = String(call.opts.scope);
      if (scope !== "project" && scope !== "user") throw new UsageError(t("inboxUnlock.cli.scopeMustBe"));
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
      t("inboxUnlock.cli.notSessionId", { ref: stripControl(ref) }),
      t("inboxUnlock.cli.useIdPrefix"),
    );
  const matches = [...new Set(known.filter((id) => id.startsWith(value)))];
  if (matches.length === 1) return matches[0] as string;
  throw new UsageError(
    matches.length === 0
      ? t("inboxUnlock.cli.noSessionStarts", { value })
      : t("inboxUnlock.cli.matchesSessions", { value, count: matches.length }),
    t("inboxUnlock.cli.useFullId"),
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
