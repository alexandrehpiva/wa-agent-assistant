/**
 * `wa watch list|show|add|edit|pause|resume|rm|fires`: the owner manages watches from the Mac.
 * `add` takes targets already resolved (alias, number, JID or `teams:<account>:<chatId>`) with a label: "--target Bruno=Bruno-Atlas".
 * `teams-chats` lists the chats of a Teams account for the owner to pick from.
 */
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import { formatClock, renderTable } from "../cli/render.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import type { WatchView } from "./service.js";
import { ruleText } from "./text.js";
import type { WatchFire } from "./types.js";

interface ModuleCaller {
  callModule<T>(method: string, input: unknown): Promise<T>;
}

async function call<T>(ctx: CliContext, method: string, input: unknown): Promise<T> {
  const api = (await ctx.api()) as unknown as Partial<ModuleCaller>;
  if (typeof api.callModule !== "function")
    throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
  return api.callModule<T>(method, input);
}

/** Value of `--work-session` in `wa watch edit` that stops forwarding. */
const WORK_SESSION_NONE = "none";

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

function pairs(list: string[], flag: string): { key: string; value: string }[] {
  return list.map((item) => {
    const at = item.indexOf("=");
    if (at <= 0 || at === item.length - 1)
      throw new UsageError(t("watchTeams.cli.mustBeLabelValue", { flag, value: item }));
    return { key: item.slice(0, at).trim(), value: item.slice(at + 1).trim() };
  });
}

function groupModes(list: string[]): { label: string; groupMode: "all" | "mentions" }[] {
  return pairs(list, "--group-mode").map(({ key, value }) => {
    if (value !== "all" && value !== "mentions") throw new UsageError(t("watchTeams.cli.groupModeValues"));
    return { label: key, groupMode: value };
  });
}

function csv(value: unknown): string[] | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : undefined;
}

/** Opções de gatilho comuns a `add` e `edit`. */
function triggerOptions(cmd: Command): Command {
  return cmd
    .option("--trigger <kind>", t("watchTeams.cli.trigger"))
    .option("--keywords <list>", t("watchTeams.cli.keywords"))
    .option("--after <minutes>", t("watchTeams.cli.after"))
    .option("--schedule <when>", t("watchTeams.cli.schedule"))
    .option("--mention-name <name>", t("watchTeams.cli.mentionName"), collect, [])
    .option("--group-mode <label=mode>", t("watchTeams.cli.groupFilter"), collect, []);
}

function triggerInput(opts: Record<string, unknown>): Record<string, unknown> {
  const keywords = csv(opts.keywords);
  const names = opts.mentionName as string[];
  return {
    ...(opts.trigger ? { trigger: String(opts.trigger) } : {}),
    ...(keywords ? { keywords } : {}),
    ...(opts.after ? { afterMin: Number(opts.after) } : {}),
    ...(opts.schedule ? { schedule: String(opts.schedule) } : {}),
    ...(names.length > 0 ? { mentionNames: names } : {}),
  };
}

const TOPIC_COLUMN_CHARS = 50;

/** Tópico entre aspas que cabe na coluna: encurta o texto (com reticências) em vez de deixar o corte levar a aspa final. */
function quotedTopic(topic: string): string {
  let chars = [...topic];
  let quoted = JSON.stringify(topic);
  while (quoted.length > TOPIC_COLUMN_CHARS && chars.length > 0) {
    chars = chars.slice(0, -1);
    quoted = JSON.stringify(`${chars.join("")}…`);
  }
  return quoted;
}

function describe(v: WatchView): string {
  const j = v.job;
  return [
    `${j.name}  (${j.id}, ${j.state}${j.pausedReason ? `: ${j.pausedReason}` : ""})`,
    t("watchTeams.cli.describe.trigger", { trigger: j.trigger, action: j.action, rule: ruleText(j) }),
    t("watchTeams.cli.describe.chats", {
      chats: v.targets
        .map(
          (target) =>
            `${target.label} (${target.kind}${target.kind === "group" ? ` ${target.groupMode}` : ""}, ${target.masked})`,
        )
        .join(", "),
    }),
    t("watchTeams.cli.describe.context", {
      messages: j.context.messages,
      ownerReplies: j.context.ownerReplies,
      sessions: j.context.sessions.length,
      paths: j.context.paths.length,
    }),
    j.context.workSession ? t("watchTeams.cli.describe.workSession", { session: j.context.workSession }) : "",
    t("watchTeams.cli.describe.limits", {
      perHour: j.maxPerHour,
      perDay: j.maxPerDay,
      bursts: v.openBursts,
      last: v.lastFire
        ? t("watchTeams.cli.describe.lastFire", {
            outcome: v.lastFire.outcome,
            time: formatClock(v.lastFire.at),
          })
        : "-",
    }),
    j.instructions ? t("watchTeams.cli.describe.instructions", { instructions: j.instructions }) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function registerWatchCli(program: Command, ctx: CliContext): void {
  const watch = program.command("watch").description(t("watchTeams.cli.watchDescription"));
  watch.addHelpText("after", t("watchTeams.cli.helpAfter"));

  ctx.action(
    watch
      .command("list")
      .description(t("watchTeams.cli.list.description"))
      .option("--all", t("watchTeams.cli.list.includeDeleted")),
    async (c) => {
      const views = await call<WatchView[]>(ctx, "watchList", { includeDeleted: Boolean(c.opts.all) });
      await ctx.emit(c, views, () =>
        views.length === 0
          ? t("watchTeams.cli.list.none")
          : renderTable(views, [
              { header: t("watchTeams.cli.table.name"), value: (v) => v.job.name, max: 30 },
              { header: t("watchTeams.cli.table.state"), value: (v) => v.job.state },
              { header: t("watchTeams.cli.table.action"), value: (v) => v.job.action },
              {
                header: t("watchTeams.cli.table.chats"),
                value: (v) => v.targets.map((target) => target.label).join(", "),
                max: 40,
              },
              {
                header: t("watchTeams.cli.table.last"),
                value: (v) => (v.lastFire ? v.lastFire.outcome : "-"),
              },
            ]),
      );
    },
  );

  ctx.action(watch.command("show <name>").description(t("watchTeams.cli.show.description")), async (c) => {
    const view = await call<WatchView>(ctx, "watchShow", { name: c.args[0] });
    await ctx.emit(c, view, () => describe(view));
  });

  ctx.action(
    triggerOptions(watch.command("add"))
      .description(t("watchTeams.cli.add.description"))
      .requiredOption("--name <name>", t("watchTeams.cli.add.name"))
      .option("--target <label=chat>", t("watchTeams.cli.add.target"), collect, [])
      .option("--action <action>", t("watchTeams.cli.add.action"))
      .option("--silence <minutes>", t("watchTeams.cli.add.silence"))
      .option("--grace <minutes>", t("watchTeams.cli.add.grace"))
      .option("--hours <window>", t("watchTeams.cli.add.hours"))
      .option("--instructions <text>", t("watchTeams.cli.add.instructions"))
      .option("--context-session <id>", t("watchTeams.cli.add.contextSession"), collect, [])
      .option("--context-path <path>", t("watchTeams.cli.add.contextPath"), collect, [])
      .option("--messages <n>", t("watchTeams.cli.messages"))
      .option("--work-session <id>", t("watchTeams.cli.add.workSession")),
    async (c) => {
      const modes = new Map(groupModes(c.opts.groupMode as string[]).map((m) => [m.label, m.groupMode]));
      const targets = pairs(c.opts.target as string[], "--target").map(({ key, value }) => ({
        label: key,
        chat: value,
        ...(modes.has(key) ? { groupMode: modes.get(key) } : {}),
      }));
      if (targets.length === 0) throw new UsageError(t("watchTeams.cli.add.noTarget"));
      const action =
        c.opts.trigger === "schedule" && (!c.opts.action || c.opts.action === "suggest_reply")
          ? "summarize"
          : c.opts.action;
      const input = {
        name: String(c.opts.name),
        ...(action ? { action: String(action) } : {}),
        ...triggerInput(c.opts),
        targets,
        ...(c.opts.silence ? { debounceMin: Number(c.opts.silence) } : {}),
        ...(c.opts.grace !== undefined ? { ownerGraceMin: Number(c.opts.grace) } : {}),
        ...(c.opts.hours ? { window: String(c.opts.hours) } : {}),
        ...(c.opts.instructions ? { instructions: String(c.opts.instructions) } : {}),
        contextSessions: c.opts.contextSession as string[],
        contextPaths: c.opts.contextPath as string[],
        ...(c.opts.messages ? { contextMessages: Number(c.opts.messages) } : {}),
        ...(c.opts.workSession ? { workSession: String(c.opts.workSession) } : {}),
      };
      const view = await call<WatchView>(ctx, "watchAdd", input);
      await ctx.emit(c, view, () => t("watchTeams.cli.add.created", { details: describe(view) }));
    },
  );

  ctx.action(
    watch
      .command("teams-chats")
      .description(t("watchTeams.cli.teamsChats.description"))
      .requiredOption("--account <alias>", t("watchTeams.cli.teamsChats.account")),
    async (c) => {
      const out = await call<{
        account: string;
        chats: { id: string; type: string; topic: string | null }[];
      }>(ctx, "watchTeamsChats", { account: String(c.opts.account) });
      await ctx.emit(c, out, () =>
        out.chats.length === 0
          ? t("watchTeams.cli.teamsChats.none", { account: out.account })
          : [
              t("watchTeams.cli.teamsChats.intro", { account: out.account }),
              t("watchTeams.cli.teamsChats.use", { account: out.account }),
              renderTable(out.chats, [
                { header: "id", value: (x) => x.id, max: 260 },
                { header: t("watchTeams.cli.table.type"), value: (x) => x.type },
                {
                  header: t("watchTeams.cli.table.topic"),
                  value: (x) => (x.topic === null ? "-" : quotedTopic(x.topic)),
                  max: 50,
                },
              ]),
            ].join("\n"),
      );
    },
  );

  ctx.action(
    triggerOptions(watch.command("edit <name>"))
      .description(t("watchTeams.cli.edit.description"))
      .option("--action <action>", t("watchTeams.cli.edit.action"))
      .option("--silence <minutes>", t("watchTeams.cli.edit.silence"))
      .option("--grace <minutes>", t("watchTeams.cli.edit.grace"))
      .option("--hours <window>", t("watchTeams.cli.edit.hours"))
      .option("--instructions <text>", t("watchTeams.cli.edit.instructions"))
      .option("--context-session <id>", t("watchTeams.cli.edit.contextSession"), collect, [])
      .option("--context-path <path>", t("watchTeams.cli.edit.contextPath"), collect, [])
      .option("--messages <n>", t("watchTeams.cli.messages"))
      .option("--cooldown <minutes>", t("watchTeams.cli.edit.cooldown"))
      .option("--work-session <id>", t("watchTeams.cli.edit.workSession", { none: WORK_SESSION_NONE }))
      .option("--add-target <label=chat>", t("watchTeams.cli.edit.addTarget"), collect, [])
      .option("--remove-target <label>", t("watchTeams.cli.edit.removeTarget"), collect, []),
    async (c) => {
      const o = c.opts;
      const sessions = o.contextSession as string[];
      const paths = o.contextPath as string[];
      const added = pairs(o.addTarget as string[], "--add-target").map(({ key, value }) => ({
        label: key,
        chat: value,
      }));
      const removed = o.removeTarget as string[];
      const modes = groupModes(o.groupMode as string[]);
      const input = {
        name: c.args[0],
        ...(o.action ? { action: String(o.action) } : {}),
        ...triggerInput(o),
        ...(o.silence ? { debounceMin: Number(o.silence) } : {}),
        ...(o.grace ? { ownerGraceMin: Number(o.grace) } : {}),
        ...(o.hours ? { window: String(o.hours) } : {}),
        ...(o.instructions !== undefined ? { instructions: String(o.instructions) } : {}),
        ...(sessions.length > 0 ? { contextSessions: sessions } : {}),
        ...(paths.length > 0 ? { contextPaths: paths } : {}),
        ...(o.messages ? { contextMessages: Number(o.messages) } : {}),
        ...(o.cooldown ? { groupCooldownMin: Number(o.cooldown) } : {}),
        ...(o.workSession
          ? { workSession: o.workSession === WORK_SESSION_NONE ? null : String(o.workSession) }
          : {}),
        ...(added.length > 0 ? { addTargets: added } : {}),
        ...(removed.length > 0 ? { removeTargets: removed } : {}),
        ...(modes.length > 0 ? { groupModes: modes } : {}),
      };
      const view = await call<WatchView & { changes: string[] }>(ctx, "watchEdit", input);
      await ctx.emit(c, view, () =>
        t("watchTeams.cli.edit.changed", { changes: view.changes.join("; "), details: describe(view) }),
      );
    },
  );

  ctx.action(watch.command("pause <name>").description(t("watchTeams.cli.pause.description")), async (c) => {
    const view = await call<WatchView>(ctx, "watchPause", { name: c.args[0] });
    await ctx.emit(c, view, () => t("watchTeams.cli.pause.done", { name: view.job.name }));
  });

  ctx.action(
    watch.command("resume <name>").description(t("watchTeams.cli.resume.description")),
    async (c) => {
      const view = await call<WatchView>(ctx, "watchResume", { name: c.args[0] });
      await ctx.emit(c, view, () => t("watchTeams.cli.resume.done", { name: view.job.name }));
    },
  );

  ctx.action(
    watch
      .command("rm <name>")
      .description(t("watchTeams.cli.rm.description"))
      .option("--yes", t("watchTeams.cli.rm.yes")),
    async (c) => {
      await ctx.confirmDestructive(c, t("watchTeams.cli.rm.confirm", { name: c.args[0] as string }));
      const out = await call<{ removed: string }>(ctx, "watchRemove", { name: c.args[0] });
      await ctx.emit(c, out, () => t("watchTeams.cli.rm.deleted", { name: out.removed }));
    },
  );

  ctx.action(
    watch
      .command("fires [name]")
      .description(t("watchTeams.cli.fires.description"))
      .option("--limit <n>", t("watchTeams.cli.fires.limit"), "20"),
    async (c) => {
      const fires = await call<WatchFire[]>(ctx, "watchFires", {
        ...(c.args[0] ? { name: c.args[0] } : {}),
        limit: Number(c.opts.limit),
      });
      await ctx.emit(c, fires, () =>
        fires.length === 0
          ? t("watchTeams.cli.fires.none")
          : renderTable(fires, [
              { header: "at", value: (f) => formatClock(f.decidedAt) },
              { header: t("watchTeams.cli.table.watch"), value: (f) => f.jobId },
              { header: t("watchTeams.cli.table.outcome"), value: (f) => f.outcome },
              { header: t("watchTeams.cli.table.seq"), value: (f) => `${f.fromSeq}..${f.toSeq}` },
            ]),
      );
    },
  );
}
