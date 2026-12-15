/**
 * Commands `wa agent status|pause|resume|kill|simulate|runs|approvals|group|topics`. They talk to the daemon
 * through the `agent*` and `topics*` routes (`DaemonClient.callModule`). Text coming from WhatsApp or from the
 * model is printed without control characters. `enable` asks for confirmation on the desktop (human gate);
 * `approve`/`deny` decide a pending T2 request locally (no WhatsApp code, but only the owner, through the CLI).
 */
import { dirname, join } from "node:path";
import {
  ASSISTANT_SETTING_KEYS,
  checkSettingValue,
  SETTING_OFF,
  type SettingChangeValue,
  SettingUnit,
  settingEntry,
} from "@wa-agent/contracts";
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import { relativeTime, renderKeyValues, renderTable, stripControl } from "../cli/render.js";
import type {
  AgentStatus,
  ApprovalRecord,
  RunRecord,
  RunTrace,
  SimulateResult,
} from "../core/agent-ports.js";
import { isoLocal } from "../core/text.js";
import { WaError } from "../core/types.js";
import {
  findTrace,
  formatTimeline,
  listTraces,
  modelRunsByHour,
  readTraceLines,
  TRACE_RETENTION_DAYS,
} from "../group-assistant/trace.js";
import { t } from "../i18n/index.js";
import {
  GROUP_CONFIG_LIMITS,
  GROUP_PURPOSES,
  type GroupAssistantConfig,
  groupPurpose,
} from "../policy/group-assistant-config.js";
import { formatRunTrace, traceListRow } from "./run-trace.js";
import { TOPIC_STATUSES, type Topic, TopicStatus, type TopicVersion } from "./topics/store.js";

interface ModuleCaller {
  callModule<T>(method: string, input: unknown): Promise<T>;
}

async function callRoute<T>(ctx: CliContext, method: string, input: unknown): Promise<T> {
  const api = (await ctx.api()) as unknown as Partial<ModuleCaller>;
  if (typeof api.callModule !== "function") {
    throw new WaError("UNSUPPORTED", t("cliCore.doctorAccept.cannotReachModules"));
  }
  return api.callModule<T>(method, input);
}

function renderStatus(s: AgentStatus, now: number, timeZone: string | null): string {
  return renderKeyValues([
    [t("agentCli.cli.labels.enabled"), s.enabled],
    [
      t("agentCli.cli.labels.paused"),
      s.paused
        ? s.pausedReason
          ? t("agentCli.cli.pausedWithReason", { reason: stripControl(s.pausedReason) })
          : t("agentCli.cli.yes")
        : t("agentCli.cli.no"),
    ],
    [t("agentCli.cli.labels.running"), s.runningRunId],
    [t("agentCli.cli.labels.queue"), s.queueDepth],
    [t("agentCli.cli.labels.pendingApprovals"), s.pendingApprovals],
    [t("agentCli.cli.labels.consecutiveFailures"), s.consecutiveFailures],
    [t("agentCli.cli.labels.sessionTurns"), s.session.turns],
    [
      t("agentCli.cli.labels.sessionStarted"),
      s.session.startedAt === null ? null : relativeTime(s.session.startedAt, now, timeZone),
    ],
    [t("agentCli.cli.labels.inboxCursor"), s.lastSeq],
  ]);
}

function runsTable(runs: RunRecord[], now: number): string {
  return renderTable(runs, [
    { header: t("agentCli.cli.columns.run"), value: (r) => r.runId },
    { header: t("agentCli.cli.columns.status"), value: (r) => r.status },
    { header: t("agentCli.cli.columns.trigger"), value: (r) => r.triggerKind },
    { header: t("agentCli.cli.columns.started"), value: (r) => relativeTime(r.startedAt, now) },
    {
      header: t("agentCli.cli.columns.turns"),
      value: (r) => (r.numTurns === null ? "" : String(r.numTurns)),
    },
    {
      header: t("agentCli.cli.columns.cost"),
      value: (r) => (r.costUsd === null ? "" : `$${r.costUsd.toFixed(3)}`),
    },
    { header: t("agentCli.cli.columns.tainted"), value: (r) => (r.tainted ? t("agentCli.cli.yes") : "") },
    { header: t("agentCli.cli.columns.failure"), value: (r) => r.failure ?? "" },
  ]);
}

function approvalsTable(rows: ApprovalRecord[], now: number): string {
  return renderTable(rows, [
    { header: t("agentCli.cli.columns.id"), value: (a) => a.id },
    { header: t("agentCli.cli.columns.status"), value: (a) => a.status },
    { header: t("agentCli.cli.columns.tier"), value: (a) => a.tier },
    { header: t("agentCli.cli.columns.tool"), value: (a) => a.toolName },
    { header: t("agentCli.cli.columns.created"), value: (a) => relativeTime(a.createdAt, now) },
    { header: t("agentCli.cli.columns.summary"), value: (a) => stripControl(a.summary), max: 60 },
  ]);
}

/** Instant of `--since`: `HH:MM` (today, local time; if in the future, yesterday) or an ISO date. */
export function parseSince(value: string, now: number): number {
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (clock) {
    const at = new Date(now);
    at.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    return at.getTime() > now ? at.getTime() - 24 * 3_600_000 : at.getTime();
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new UsageError(t("agentCli.cli.sinceInvalid"));
  return parsed;
}

interface ReplaySummary {
  found: number;
  queued: number;
  alreadyHandled: number;
  overCap: number;
  ignored: number;
  truncated?: boolean;
}

const toInt = (value: string): number => {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(t("agentCli.cli.notNonNegativeInteger", { value }));
  return n;
};

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

function groupsTable(groups: readonly GroupAssistantConfig[]): string {
  if (groups.length === 0) return t("agentCli.cli.noGroupInChat");
  return renderTable(
    [...groups],
    [
      { header: t("agentCli.cli.columns.group"), value: (g) => g.jid },
      { header: t("agentCli.cli.columns.name"), value: (g) => stripControl(g.name), max: 30 },
      {
        header: t("agentCli.cli.columns.on"),
        value: (g) => (g.enabled ? t("agentCli.cli.yes") : t("agentCli.cli.no")),
      },
      {
        header: t("agentCli.cli.columns.senders"),
        value: (g) => String(g.allowedSenders.length),
        align: "right",
      },
      {
        header: t("agentCli.cli.columns.files"),
        value: (g) => String(g.contextFiles.length),
        align: "right",
      },
      { header: t("agentCli.cli.columns.schedules"), value: (g) => g.schedules.join(",") || "-", max: 40 },
      {
        header: t("agentCli.cli.columns.maxPerHour"),
        value: (g) => String(g.maxRepliesPerHour),
        align: "right",
      },
      {
        header: t("agentCli.cli.columns.browser"),
        value: (g) => (g.browser ? t("agentCli.cli.yes") : t("agentCli.cli.no")),
      },
      { header: t("agentCli.cli.columns.purpose"), value: (g) => groupPurpose(g) },
      {
        header: t("agentCli.cli.columns.skills"),
        value: (g) => g.skills.map((s) => s.split("/").at(-1) ?? s).join(",") || "-",
        max: 30,
      },
    ],
  );
}

/** `wa agent group list|set|remove`, the official way to configure the group assistant (human gate). */
function registerGroupCli(agent: Command, ctx: CliContext): void {
  const group = agent.command("group").description(t("agentCli.cli.groupDescription"));
  group.addHelpText("after", t("agentCli.cli.groupHelp"));
  const current = async (): Promise<GroupAssistantConfig[]> => {
    const cfg = await callRoute<{ groups?: GroupAssistantConfig[] }>(ctx, "agentConfig", {});
    return cfg.groups ?? [];
  };
  const update = (groups: unknown[]) =>
    callRoute<{ groups: GroupAssistantConfig[] }>(ctx, "agentGroupsUpdate", { groups });

  ctx.action(group.command("list").description(t("agentCli.cli.groupList")), async (call) => {
    const groups = await current();
    await ctx.emit(call, { groups }, () => groupsTable(groups));
  });

  ctx.action(
    group
      .command("set")
      .description(t("agentCli.cli.groupSet"))
      .argument("<jid>", t("agentCli.cli.groupSetJid"))
      .requiredOption("--name <name>", t("agentCli.cli.groupNameOpt"))
      .option("--sender <who>", t("agentCli.cli.groupSenderOpt"), collect)
      .option("--file <path>", t("agentCli.cli.groupFileOpt"), collect)
      .option("--schedule <routine>", t("agentCli.cli.groupScheduleOpt"), collect)
      .option(
        "--max-per-hour <n>",
        t("agentCli.cli.groupMaxPerHourOpt", { max: GROUP_CONFIG_LIMITS.maxRepliesPerHour }),
        toInt,
      )
      .option(
        "--max-photos-per-hour <n>",
        t("agentCli.cli.groupMaxPhotosOpt", { max: GROUP_CONFIG_LIMITS.maxPhotosPerHour }),
        toInt,
      )
      .option(
        "--purpose <purpose>",
        t("agentCli.cli.groupPurposeOpt", { purposes: GROUP_PURPOSES.join(" or ") }),
      )
      .option("--browser", t("agentCli.cli.groupBrowserOpt"))
      .option("--skill <name>", t("agentCli.cli.groupSkillOpt"), collect)
      .option("--disable", t("agentCli.cli.groupDisableOpt")),
    async (call) => {
      const jid = String(call.args[0] ?? "").trim();
      const entry = {
        jid,
        name: String(call.opts.name),
        allowedSenders: (call.opts.sender as string[] | undefined) ?? [],
        contextFiles: (call.opts.file as string[] | undefined) ?? [],
        schedules: (call.opts.schedule as string[] | undefined) ?? [],
        ...(Number.isInteger(call.opts.maxPerHour) ? { maxRepliesPerHour: call.opts.maxPerHour } : {}),
        ...(Number.isInteger(call.opts.maxPhotosPerHour)
          ? { maxPhotosPerHour: call.opts.maxPhotosPerHour }
          : {}),
        ...(typeof call.opts.purpose === "string" ? { purpose: call.opts.purpose } : {}),
        browser: call.opts.browser === true,
        skills: (call.opts.skill as string[] | undefined) ?? [],
        enabled: call.opts.disable !== true,
      };
      const others = (await current()).filter((g) => g.jid.toLowerCase() !== jid.toLowerCase());
      const out = await update([...others, entry]);
      await ctx.emit(call, out, () => t("agentCli.cli.groupsNow", { table: groupsTable(out.groups) }));
    },
  );

  ctx.action(
    group
      .command("replay")
      .description(t("agentCli.cli.groupReplay"))
      .argument("<jid>", t("agentCli.cli.groupJid"))
      .requiredOption("--since <when>", t("agentCli.cli.sinceReplay"))
      .option(
        "--limit <n>",
        t("agentCli.cli.groupReplayLimit", { max: GROUP_CONFIG_LIMITS.replayMax }),
        toInt,
      ),
    async (call) => {
      const sinceMs = parseSince(String(call.opts.since), ctx.now());
      const out = await callRoute<ReplaySummary>(ctx, "agentGroupReplay", {
        jid: String(call.args[0] ?? "").trim(),
        sinceMs,
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, out, () => {
        const args = {
          queued: out.queued,
          found: out.found,
          since: isoLocal(sinceMs, timeZone),
          alreadyHandled: out.alreadyHandled,
          ignored: out.ignored,
          overCap: out.overCap,
        };
        return out.truncated
          ? t("agentCli.cli.replayDoneTruncated", args)
          : t("agentCli.cli.replayDone", args);
      });
    },
  );

  // Trace of each group assistant run (JSONL files in the daemon state; works without the daemon).
  const traceDir = (): string => join(dirname(ctx.deps.policy.configPath), "traces", "group");
  const trace = group
    .command("trace")
    .description(t("agentCli.cli.groupTraceDescription", { days: TRACE_RETENTION_DAYS }));
  trace.addHelpText("after", t("agentCli.cli.groupTraceHelpAfter"));
  ctx.action(
    trace
      .command("list")
      .description(t("agentCli.cli.traceList"))
      .option("--since <when>", t("agentCli.cli.traceSince"))
      .option("--limit <n>", t("agentCli.cli.traceLimit"), toInt),
    async (call) => {
      const sinceMs =
        call.opts.since === undefined
          ? ctx.now() - 24 * 3_600_000
          : parseSince(String(call.opts.since), ctx.now());
      const limit = Number.isInteger(call.opts.limit) ? Math.max(1, Number(call.opts.limit)) : 30;
      const all = listTraces(traceDir(), sinceMs);
      const rows = all.slice(0, limit);
      // Model runs per group and hour (all of the period, not only the `limit` rows), with no cap.
      const hours = modelRunsByHour(all, await ctx.timeZone());
      await ctx.emit(call, rows, () =>
        rows.length === 0
          ? t("agentCli.cli.noRunsInPeriod")
          : [
              renderTable(rows, [
                { header: t("agentCli.cli.columns.run"), value: (r) => r.id },
                {
                  header: t("agentCli.cli.columns.started"),
                  value: (r) => r.startedAt.replace("T", " ").slice(0, 19),
                },
                {
                  header: t("agentCli.cli.columns.took"),
                  value: (r) => (r.ms === null ? "-" : `${(r.ms / 1000).toFixed(1)}s`),
                },
                { header: t("agentCli.cli.columns.outcome"), value: (r) => r.outcome ?? "running" },
                { header: t("agentCli.cli.columns.tools"), value: (r) => String(r.tools) },
                {
                  header: t("agentCli.cli.columns.reply"),
                  value: (r) =>
                    r.replyChars === null ? "-" : t("agentCli.cli.replyChars", { count: r.replyChars }),
                },
                { header: t("agentCli.cli.columns.model"), value: (r) => String(r.modelRuns) },
              ]),
              ...(hours.length === 0
                ? []
                : [
                    "",
                    t("agentCli.cli.modelRunsHeading"),
                    renderTable(hours, [
                      { header: t("agentCli.cli.columns.group"), value: (h) => stripControl(h.name) },
                      { header: t("agentCli.cli.columns.hour"), value: (h) => h.hour },
                      { header: t("agentCli.cli.columns.modelRuns"), value: (h) => String(h.runs) },
                      { header: t("agentCli.cli.columns.bursts"), value: (h) => String(h.bursts) },
                      { header: t("agentCli.cli.columns.answered"), value: (h) => String(h.answered) },
                    ]),
                  ]),
            ].join("\n"),
      );
    },
  );
  ctx.action(
    trace
      .command("show")
      .description(t("agentCli.cli.traceShow"))
      .argument("<run>", t("agentCli.cli.groupTraceRunArg")),
    async (call) => {
      const file = findTrace(traceDir(), String(call.args[0] ?? "").trim());
      if (!file) throw new UsageError(t("agentCli.cli.noSuchGroupRun"));
      const lines = readTraceLines(file);
      await ctx.emit(call, lines, () => `${file}\n\n${stripControl(formatTimeline(lines))}`);
    },
  );

  ctx.action(
    group
      .command("remove")
      .description(t("agentCli.cli.groupRemove"))
      .argument("<jid>", t("agentCli.cli.groupJid")),
    async (call) => {
      const jid = String(call.args[0] ?? "")
        .trim()
        .toLowerCase();
      const kept = (await current()).filter((g) => g.jid.toLowerCase() !== jid);
      const out = await update(kept);
      await ctx.emit(call, out, () => t("agentCli.cli.groupsNow", { table: groupsTable(out.groups) }));
    },
  );
}

/** Receipt of `topicsSave` (the route never returns the subject text). */
interface TopicSaveReceipt {
  id: string;
  status: TopicStatus;
  version: number;
  unverified: boolean;
}

function topicsTable(topics: readonly Topic[], now: number, timeZone: string | null): string {
  return renderTable(
    [...topics],
    [
      { header: t("agentCli.cli.columns.id"), value: (topic) => topic.id },
      { header: t("agentCli.cli.columns.status"), value: (topic) => topic.status },
      {
        header: t("agentCli.cli.columns.unverified"),
        value: (topic) => (topic.unverified ? t("agentCli.cli.yes") : ""),
      },
      { header: t("agentCli.cli.columns.title"), value: (topic) => topic.title, max: 50 },
      { header: t("agentCli.cli.columns.session"), value: (topic) => topic.sessionName ?? "", max: 30 },
      {
        header: t("agentCli.cli.columns.updated"),
        value: (topic) => relativeTime(topic.updatedAt, now, timeZone),
      },
    ],
  );
}

function describeTopic(topic: Topic, history: readonly TopicVersion[], timeZone: string | null): string {
  const flags = [topic.status, topic.unverified ? "UNVERIFIED" : ""].filter(Boolean).join(", ");
  const session = topic.sessionName ?? topic.sessionId;
  return [
    `${stripControl(topic.title)}  (${topic.id}, v${topic.version}, ${flags})`,
    t("agentCli.cli.topicMeta", {
      session: session === null ? "-" : stripControl(session),
      updated: isoLocal(topic.updatedAt, timeZone),
    }),
    "",
    stripControl(topic.summary),
    "",
    renderTable([...history].reverse(), [
      { header: t("agentCli.cli.columns.version"), value: (v) => String(v.version), align: "right" },
      { header: t("agentCli.cli.columns.when"), value: (v) => isoLocal(v.changedAt, timeZone) },
      { header: t("agentCli.cli.columns.status"), value: (v) => v.status },
      {
        header: t("agentCli.cli.columns.by"),
        value: (v) => (v.runId === null ? t("agentCli.cli.byDaemonOwner") : v.runId),
      },
      { header: t("agentCli.cli.columns.summary"), value: (v) => v.summary, max: 60 },
    ]),
  ].join("\n");
}

function parseTopicStatus(value: string): TopicStatus {
  const status = TOPIC_STATUSES.find((s) => s === value);
  if (!status)
    throw new UsageError(t("agentCli.cli.statusMustBeOneOf", { statuses: TOPIC_STATUSES.join(", ") }));
  return status;
}

/**
 * `wa agent topics list|show|verify|archive`: the owner reviews the working memory by subject that the assistant
 * keeps, clears the `unverified` label of a subject they reviewed and archives what they no longer want in the
 * prompt. An unverified subject is what blocks saving a directive; these commands are the owner's way to unblock it.
 */
function registerTopicsCli(agent: Command, ctx: CliContext): void {
  const topics = agent.command("topics").description(t("agentCli.cli.topicsDescription"));
  topics.addHelpText("after", t("agentCli.cli.topicsHelpAfter"));

  ctx.action(
    topics
      .command("list")
      .description(t("agentCli.cli.topicsList"))
      .option(
        "--status <status>",
        t("agentCli.cli.topicsStatusOpt", { statuses: TOPIC_STATUSES.join(", ") }),
        parseTopicStatus,
      )
      .option("--query <words>", t("agentCli.cli.topicsQueryOpt"))
      .option("--limit <n>", t("agentCli.cli.topicsLimitOpt"), toInt),
    async (call) => {
      const rows = await callRoute<Topic[]>(ctx, "topicsList", {
        ...(call.opts.status ? { status: call.opts.status as TopicStatus } : {}),
        ...(call.opts.query ? { query: String(call.opts.query) } : {}),
        ...(Number.isInteger(call.opts.limit) && Number(call.opts.limit) > 0
          ? { limit: call.opts.limit }
          : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, rows, () => topicsTable(rows, ctx.now(), timeZone));
    },
  );

  ctx.action(
    topics
      .command("show")
      .description(t("agentCli.cli.topicsShow"))
      .argument("<id>", t("agentCli.cli.subjectIdArg")),
    async (call) => {
      const out = await callRoute<{ topic: Topic; history: TopicVersion[] }>(ctx, "topicsGet", {
        id: call.args[0] ?? "",
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, out, () => describeTopic(out.topic, out.history, timeZone));
    },
  );

  ctx.action(
    topics
      .command("verify")
      .description(t("agentCli.cli.topicsVerify"))
      .argument("<id>", t("agentCli.cli.subjectIdArg")),
    async (call) => {
      const out = await callRoute<TopicSaveReceipt>(ctx, "topicsSave", {
        id: call.args[0] ?? "",
        verify: true,
      });
      await ctx.emit(call, out, () => t("agentCli.cli.verified", { id: out.id, status: out.status }));
    },
  );

  ctx.action(
    topics
      .command("archive")
      .description(t("agentCli.cli.topicsArchive"))
      .argument("<id>", t("agentCli.cli.subjectIdArg"))
      .option("-y, --yes", t("agentCli.cli.archiveYesOpt")),
    async (call) => {
      const id = call.args[0] ?? "";
      await ctx.confirmDestructive(call, t("agentCli.cli.confirmArchive", { id }));
      const out = await callRoute<TopicSaveReceipt>(ctx, "topicsSave", { id, status: TopicStatus.Archived });
      await ctx.emit(call, out, () => t("agentCli.cli.archived", { id: out.id, version: out.version }));
    },
  );
}

/** `wa agent web-channel enable|disable|status`: the panel chat switch (enabling asks the authenticator code). */
function registerWebChannelCli(agent: Command, ctx: CliContext): void {
  const web = agent.command("web-channel").description(t("agentCli.cli.webChannelDescription"));
  const show = (enabled: boolean) =>
    enabled ? t("agentCli.cli.webChannelOn") : t("agentCli.cli.webChannelOff");
  for (const [name, enabled] of [
    ["enable", true],
    ["disable", false],
  ] as const) {
    ctx.action(
      web
        .command(name)
        .description(enabled ? t("agentCli.cli.webChannelEnable") : t("agentCli.cli.webChannelDisable")),
      async (call) => {
        // Enabling without a terminal: the daemon asks the owner for the code on WhatsApp and this call waits.
        if (enabled && !(process.stdin.isTTY && process.stderr.isTTY)) {
          process.stderr.write(t("agentCli.cli.webChannelNoTerminal"));
        }
        const out = await callRoute<{ enabled: boolean }>(ctx, "agentWebChannelUpdate", { enabled });
        await ctx.emit(call, out, () => show(out.enabled));
      },
    );
  }
  ctx.action(web.command("status").description(t("agentCli.cli.webChannelStatus")), async (call) => {
    const cfg = await callRoute<{ webChannel?: { enabled?: boolean } }>(ctx, "agentConfig", {});
    const out = { enabled: cfg.webChannel?.enabled === true };
    await ctx.emit(call, out, () => show(out.enabled));
  });
}

/** Words that mean "back to the default" in `wa agent set`. */
const SETTING_DEFAULT_WORDS: ReadonlySet<string> = new Set(["default", "padrao", "padrão"]);

/** A number, `off` or `default` typed after the key of `wa agent set`. */
const FLAG_ON_WORDS: ReadonlySet<string> = new Set(["true", "on", "yes", "1"]);
const FLAG_OFF_WORDS: ReadonlySet<string> = new Set(["false", "off", "no", "0"]);

function parseSettingValue(raw: string, key: string): SettingChangeValue {
  const word = raw.trim().toLowerCase();
  // A switch reads as words too (`true`, `on`, `yes`, `false`, `off`, `no`): on is 1 and off is 0 in the registry.
  if (settingEntry(key)?.unit === SettingUnit.Flag) {
    if (FLAG_ON_WORDS.has(word)) return 1;
    if (FLAG_OFF_WORDS.has(word)) return 0;
  }
  if (word === SETTING_OFF) return SETTING_OFF;
  if (SETTING_DEFAULT_WORDS.has(word)) return null;
  if (/^\d+(\.\d+)?$/.test(word)) return Number(word);
  throw new UsageError(t("agentCli.cli.settingBadValue", { key, value: stripControl(raw) }));
}

const showSettingValue = (value: number | null): string =>
  value === null ? t("agentCli.cli.settingOff") : String(value);

/**
 * `wa agent set <key> <value>`: changes one adjustable assistant key (the ones of the panel's Settings screen), with
 * the same rules. Raising a limit asks for the authenticator code (in the terminal or, without a terminal, on WhatsApp).
 */
function registerSettingCli(agent: Command, ctx: CliContext): void {
  const keys = ASSISTANT_SETTING_KEYS.map((key) => {
    const entry = settingEntry(key);
    return entry === undefined ? key : `${key} (${entry.min} - ${entry.max})`;
  });
  const command = agent
    .command("set")
    .description(t("agentCli.cli.settingSet"))
    .argument("<key>", t("agentCli.cli.settingKeyArg"))
    .argument("<value>", t("agentCli.cli.settingValueArg"));
  command.addHelpText("after", t("agentCli.cli.settingHelpAfter", { keys: keys.join("\n  ") }));
  ctx.action(command, async (call) => {
    const [key = "", rawValue = ""] = call.args;
    const entry = settingEntry(key);
    if (entry === undefined || !ASSISTANT_SETTING_KEYS.includes(key)) {
      throw new UsageError(
        t("agentCli.cli.settingUnknownKey", { key: stripControl(key) }),
        t("agentCli.cli.settingValidKeys", { keys: ASSISTANT_SETTING_KEYS.join(", ") }),
      );
    }
    const value = parseSettingValue(rawValue, key);
    const verdict = checkSettingValue(entry, value);
    if (verdict === "off-not-allowed") throw new UsageError(t("agentCli.cli.settingCannotBeOff", { key }));
    if (verdict === "out-of-range") {
      throw new UsageError(t("agentCli.cli.settingOutOfRange", { key, min: entry.min, max: entry.max }));
    }
    // Without a terminal a loosening is asked on WhatsApp and this call waits for the owner's answer.
    if (!(process.stdin.isTTY && process.stderr.isTTY)) {
      process.stderr.write(t("agentCli.cli.settingNoTerminal"));
    }
    const out = await callRoute<{
      key: string;
      previous: number | null;
      value: number | null;
      changed: boolean;
    }>(ctx, "agentSettingUpdate", { key, value });
    await ctx.emit(call, out, () =>
      out.changed
        ? t("agentCli.cli.settingChanged", {
            key: out.key,
            from: showSettingValue(out.previous),
            to: showSettingValue(out.value),
          })
        : t("agentCli.cli.settingUnchanged", { key: out.key, value: showSettingValue(out.value) }),
    );
  });
}

export function registerAgentCli(program: Command, ctx: CliContext): void {
  const agent = program.command("agent").description(t("agentCli.cli.agentDescription"));
  agent.addHelpText("after", t("agentCli.cli.agentHelpAfter"));

  ctx.action(agent.command("enable").description(t("agentCli.cli.agentEnable")), async (call) => {
    const out = await callRoute<{ enabled: true; running: boolean }>(ctx, "agentEnable", {});
    await ctx.emit(call, out, () =>
      out.running ? t("agentCli.cli.enabledRunning") : t("agentCli.cli.enabledFailed"),
    );
  });

  ctx.action(agent.command("disable").description(t("agentCli.cli.agentDisable")), async (call) => {
    const out = await callRoute<{ enabled: false }>(ctx, "agentDisable", {});
    await ctx.emit(call, out, () => t("agentCli.cli.disabled"));
  });

  registerWebChannelCli(agent, ctx);
  registerSettingCli(agent, ctx);

  for (const [name, approve] of [
    ["approve", true],
    ["deny", false],
  ] as const) {
    ctx.action(
      agent
        .command(name)
        .description(approve ? t("agentCli.cli.approveDescription") : t("agentCli.cli.denyDescription"))
        .argument("<id>", t("agentCli.cli.approvalIdArg")),
      async (call) => {
        const out = await callRoute<{ id: string; outcome: string }>(
          ctx,
          approve ? "agentApprove" : "agentDeny",
          { id: call.args[0] ?? "" },
        );
        await ctx.emit(call, out, () => `${out.id}: ${out.outcome}`);
      },
    );
  }

  ctx.action(agent.command("config").description(t("agentCli.cli.agentConfig")), async (call) => {
    const out = await callRoute<Record<string, unknown>>(ctx, "agentConfig", {});
    await ctx.emit(call, out, () => JSON.stringify(out, null, 2));
  });

  ctx.action(agent.command("status").description(t("agentCli.cli.agentStatus")), async (call) => {
    const status = await callRoute<AgentStatus>(ctx, "agentStatus", {});
    const timeZone = await ctx.timeZone();
    await ctx.emit(call, status, () => renderStatus(status, ctx.now(), timeZone));
  });

  ctx.action(
    agent
      .command("pause")
      .description(t("agentCli.cli.agentPause"))
      .option("--reason <text>", t("agentCli.cli.pauseReasonOpt")),
    async (call) => {
      const out = await callRoute<{ paused: true }>(ctx, "agentPause", {
        ...(call.opts.reason ? { reason: String(call.opts.reason) } : {}),
      });
      await ctx.emit(call, out, () => t("agentCli.cli.paused"));
    },
  );

  registerGroupCli(agent, ctx);
  registerTopicsCli(agent, ctx);

  ctx.action(agent.command("resume").description(t("agentCli.cli.agentResume")), async (call) => {
    const out = await callRoute<{ paused: false }>(ctx, "agentResume", {});
    await ctx.emit(call, out, () => t("agentCli.cli.resumed"));
  });

  ctx.action(agent.command("kill").description(t("agentCli.cli.agentKill")), async (call) => {
    const out = await callRoute<{ cancelledRuns: number }>(ctx, "agentKill", {});
    await ctx.emit(call, out, () => t("agentCli.cli.killed", { cancelledRuns: out.cancelledRuns }));
  });

  ctx.action(
    agent
      .command("catch-up")
      .description(t("agentCli.cli.catchUp"))
      .option("--since <time>", t("agentCli.cli.catchUpSince")),
    async (call) => {
      const since =
        call.opts.since === undefined ? undefined : parseSince(String(call.opts.since), Date.now());
      const out = await callRoute<{ ran: number; skipped: number }>(ctx, "agentCatchUp", {
        ...(since === undefined ? {} : { sinceMs: since }),
      });
      await ctx.emit(call, out, () =>
        t("agentCli.cli.catchUpStarted", { ran: out.ran, skipped: out.skipped }),
      );
    },
  );

  ctx.action(
    agent
      .command("simulate")
      .description(t("agentCli.cli.simulate"))
      .argument("[text]", t("agentCli.cli.simulateText"))
      .option("--audio <file>", t("agentCli.cli.simulateAudio"))
      .option("--capture", t("agentCli.cli.simulateCapture"))
      .option("--age <sec>", t("agentCli.cli.simulateAge"), toInt)
      .option("--forwarded", t("agentCli.cli.simulateForwarded"))
      .option("--id <id>", t("agentCli.cli.simulateId")),
    async (call) => {
      const text = call.args[0];
      const out = await callRoute<SimulateResult>(ctx, "agentSimulate", {
        ...(text ? { text } : {}),
        ...(call.opts.audio ? { audioPath: String(call.opts.audio) } : {}),
        ...(call.opts.capture ? { replyMode: "capture" } : {}),
        ...(Number.isInteger(call.opts.age) ? { ageSec: call.opts.age } : {}),
        ...(call.opts.forwarded ? { forwarded: true } : {}),
        ...(call.opts.id ? { messageId: String(call.opts.id) } : {}),
      });
      await ctx.emit(call, out, () => {
        const verdict = out.decision.trigger
          ? t("agentCli.cli.simulateTriggered", { origin: out.decision.origin })
          : t("agentCli.cli.simulateIgnored", { reason: out.decision.reason });
        const lines = [
          t("agentCli.cli.simulateLine", { verdict, messageId: out.messageId, runId: out.runId ?? "-" }),
        ];
        for (const reply of out.captured ?? []) lines.push("", stripControl(reply));
        return lines.join("\n");
      });
    },
  );

  ctx.action(
    agent
      .command("runs")
      .description(t("agentCli.cli.agentRuns"))
      .option("--limit <n>", t("agentCli.cli.howMany"), toInt),
    async (call) => {
      const runs = await callRoute<RunRecord[]>(ctx, "agentRuns", {
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      await ctx.emit(call, runs, () => runsTable(runs, ctx.now()));
    },
  );

  // Trace of each self-chat run (from the assistant database, through the daemon; no message content).
  const ownTrace = agent.command("trace").description(t("agentCli.cli.ownTraceDescription"));
  ownTrace.addHelpText("after", t("agentCli.cli.ownTraceHelpAfter"));
  ctx.action(
    ownTrace
      .command("list")
      .description(t("agentCli.cli.traceList"))
      .option("--since <when>", t("agentCli.cli.traceSince"))
      .option("-n, --limit <n>", t("agentCli.cli.traceLimit"), toInt),
    async (call) => {
      const sinceMs =
        call.opts.since === undefined
          ? ctx.now() - 24 * 3_600_000
          : parseSince(String(call.opts.since), ctx.now());
      const limit = Number.isInteger(call.opts.limit) ? Math.max(1, Number(call.opts.limit)) : 30;
      const timeZone = await ctx.timeZone();
      const traces = await callRoute<RunTrace[]>(ctx, "agentTraces", { sinceMs, limit });
      await ctx.emit(call, traces, () =>
        traces.length === 0
          ? t("agentCli.cli.noRunsInPeriod")
          : renderTable(
              traces.map((trace) => traceListRow(trace, timeZone)),
              [
                { header: t("agentCli.cli.columns.run"), key: "run" },
                { header: t("agentCli.cli.columns.started"), key: "started" },
                { header: t("agentCli.cli.columns.trigger"), key: "trigger" },
                { header: t("agentCli.cli.columns.took"), key: "took" },
                { header: t("agentCli.cli.columns.status"), key: "status" },
                { header: t("agentCli.cli.columns.tools"), key: "tools" },
                { header: t("agentCli.cli.columns.reply"), key: "reply" },
              ].map(({ header, key }) => ({
                header,
                value: (row: Record<string, string>) => stripControl(row[key] ?? ""),
              })),
            ),
      );
    },
  );
  ctx.action(
    ownTrace
      .command("show")
      .description(t("agentCli.cli.traceShow"))
      .argument("<run>", t("agentCli.cli.ownTraceRunArg")),
    async (call) => {
      const runId = String(call.args[0] ?? "").trim();
      const timeZone = await ctx.timeZone();
      const [trace] = await callRoute<RunTrace[]>(ctx, "agentTraces", { runId });
      if (!trace) throw new UsageError("No such run. List them with: wa agent trace list");
      await ctx.emit(call, trace, () => stripControl(formatRunTrace(trace, timeZone)));
    },
  );

  ctx.action(
    agent
      .command("approvals")
      .description(t("agentCli.cli.approvals"))
      .option("--limit <n>", t("agentCli.cli.howMany"), toInt),
    async (call) => {
      const rows = await callRoute<ApprovalRecord[]>(ctx, "agentApprovals", {
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      await ctx.emit(call, rows, () => approvalsTable(rows, ctx.now()));
    },
  );
}
