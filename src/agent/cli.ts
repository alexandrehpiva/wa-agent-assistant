/**
 * Commands `wa agent status|pause|resume|kill|simulate|runs|approvals|group|topics`. They talk to the daemon
 * through the `agent*` and `topics*` routes (`DaemonClient.callModule`). Text coming from WhatsApp or from the
 * model is printed without control characters. `enable` asks for confirmation on the desktop (human gate);
 * `approve`/`deny` decide a pending T2 request locally (no WhatsApp code, but only the owner, through the CLI).
 */
import { dirname, join } from "node:path";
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
    throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
  }
  return api.callModule<T>(method, input);
}

function renderStatus(s: AgentStatus, now: number, timeZone: string | null): string {
  return renderKeyValues([
    ["enabled", s.enabled],
    ["paused", s.paused ? `yes${s.pausedReason ? ` (${stripControl(s.pausedReason)})` : ""}` : "no"],
    ["running", s.runningRunId],
    ["queue", s.queueDepth],
    ["pending approvals", s.pendingApprovals],
    ["consecutive failures", s.consecutiveFailures],
    ["session turns", s.session.turns],
    [
      "session started",
      s.session.startedAt === null ? null : relativeTime(s.session.startedAt, now, timeZone),
    ],
    ["inbox cursor", s.lastSeq],
  ]);
}

function runsTable(runs: RunRecord[], now: number): string {
  return renderTable(runs, [
    { header: "run", value: (r) => r.runId },
    { header: "status", value: (r) => r.status },
    { header: "trigger", value: (r) => r.triggerKind },
    { header: "started", value: (r) => relativeTime(r.startedAt, now) },
    { header: "turns", value: (r) => (r.numTurns === null ? "" : String(r.numTurns)) },
    { header: "cost", value: (r) => (r.costUsd === null ? "" : `$${r.costUsd.toFixed(3)}`) },
    { header: "tainted", value: (r) => (r.tainted ? "yes" : "") },
    { header: "failure", value: (r) => r.failure ?? "" },
  ]);
}

function approvalsTable(rows: ApprovalRecord[], now: number): string {
  return renderTable(rows, [
    { header: "id", value: (a) => a.id },
    { header: "status", value: (a) => a.status },
    { header: "tier", value: (a) => a.tier },
    { header: "tool", value: (a) => a.toolName },
    { header: "created", value: (a) => relativeTime(a.createdAt, now) },
    { header: "summary", value: (a) => stripControl(a.summary), max: 60 },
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
  if (Number.isNaN(parsed)) throw new UsageError('--since must be HH:MM or an ISO date-time, e.g. "17:24"');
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
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`Expected a non-negative integer, got "${value}".`);
  return n;
};

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

function groupsTable(groups: readonly GroupAssistantConfig[]): string {
  if (groups.length === 0) return "(no group: the assistant answers only in your own chat)";
  return renderTable(
    [...groups],
    [
      { header: "group", value: (g) => g.jid },
      { header: "name", value: (g) => stripControl(g.name), max: 30 },
      { header: "on", value: (g) => (g.enabled ? "yes" : "no") },
      { header: "senders", value: (g) => String(g.allowedSenders.length), align: "right" },
      { header: "files", value: (g) => String(g.contextFiles.length), align: "right" },
      { header: "schedules", value: (g) => g.schedules.join(",") || "-", max: 40 },
      { header: "max/h", value: (g) => String(g.maxRepliesPerHour), align: "right" },
      { header: "browser", value: (g) => (g.browser ? "yes" : "no") },
      { header: "purpose", value: (g) => groupPurpose(g) },
      {
        header: "skills",
        value: (g) => g.skills.map((s) => s.split("/").at(-1) ?? s).join(",") || "-",
        max: 30,
      },
    ],
  );
}

/** `wa agent group list|set|remove`, the official way to configure the group assistant (human gate). */
function registerGroupCli(agent: Command, ctx: CliContext): void {
  const group = agent
    .command("group")
    .description(
      "Groups where the assistant answers on the spot (changing them asks the authenticator code)",
    );
  group.addHelpText(
    "after",
    `
Only the people in --sender (and you) can make it answer; it reads the files in --file as context (a "*" is allowed in
the file name: the 3 newest matches); --schedule lists the scheduled routines whose daily time it may change.
Everything that grants more asks the code of the authenticator, in your own chat when run without a terminal.

Examples:
  $ wa agent group list
  $ wa agent group set 120363000000000000@g.us --name "Research" --sender 5511900000000 \
      --file "/Users/me/Vault/Search/Criteria.md" --file "/Users/me/Vault/Search/Results *.md" \
      --schedule apartment-search-8am --max-per-hour 12
  $ wa agent group remove 120363000000000000@g.us`,
  );
  const current = async (): Promise<GroupAssistantConfig[]> => {
    const cfg = await callRoute<{ groups?: GroupAssistantConfig[] }>(ctx, "agentConfig", {});
    return cfg.groups ?? [];
  };
  const update = (groups: unknown[]) =>
    callRoute<{ groups: GroupAssistantConfig[] }>(ctx, "agentGroupsUpdate", { groups });

  ctx.action(group.command("list").description("Show the configured groups"), async (call) => {
    const groups = await current();
    await ctx.emit(call, { groups }, () => groupsTable(groups));
  });

  ctx.action(
    group
      .command("set")
      .description("Add a group or replace its whole entry")
      .argument("<jid>", "group JID (see `wa groups`)")
      .requiredOption("--name <name>", "group name (shown in notices)")
      .option("--sender <who>", "allowed sender: phone, JID or LID (repeat; you are always allowed)", collect)
      .option("--file <path>", "context file, folder or name with * (repeat)", collect)
      .option("--schedule <routine>", "scheduled routine it may reschedule (repeat)", collect)
      .option("--max-per-hour <n>", `replies per hour (1 to ${GROUP_CONFIG_LIMITS.maxRepliesPerHour})`, toInt)
      .option(
        "--max-photos-per-hour <n>",
        `ad photos the daemon may send per hour (0 turns photos off, up to ${GROUP_CONFIG_LIMITS.maxPhotosPerHour})`,
        toInt,
      )
      .option(
        "--purpose <purpose>",
        `what the group is for: ${GROUP_PURPOSES.join(" or ")} (default research); shopping_list keeps the group's shopping list in the daemon`,
      )
      .option("--browser", "give it the daemon's isolated headless browser (no login, no downloads)")
      .option(
        "--skill <name>",
        "owner skill to load as instructions: a folder in ~/.claude/skills or an absolute path (repeat)",
        collect,
      )
      .option("--disable", "keep the group listed but off"),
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
      await ctx.emit(call, out, () => `Groups now:\n${groupsTable(out.groups)}`);
    },
  );

  ctx.action(
    group
      .command("replay")
      .description("Answer again the group messages that got no reply since a time (voice notes included)")
      .argument("<jid>", "group JID")
      .requiredOption("--since <when>", "HH:MM today (local time) or an ISO date-time")
      .option(
        "--limit <n>",
        `at most this many messages (1 to ${GROUP_CONFIG_LIMITS.replayMax}, default ${GROUP_CONFIG_LIMITS.replayMax})`,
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
      await ctx.emit(
        call,
        out,
        () =>
          `Queued ${out.queued} of ${out.found} message(s) since ${isoLocal(sinceMs, timeZone)} ` +
          `(already handled: ${out.alreadyHandled}, ignored by the rules: ${out.ignored}, over the cap: ${out.overCap}). ` +
          (out.truncated
            ? "There were more messages in that period than could be read: the oldest were left out, so use a newer --since. "
            : "") +
          "The answer is posted in the group in a few seconds.",
      );
    },
  );

  // Trace of each group assistant run (JSONL files in the daemon state; works without the daemon).
  const traceDir = (): string => join(dirname(ctx.deps.policy.configPath), "traces", "group");
  const trace = group
    .command("trace")
    .description(`What the group assistant did in each run (kept ${TRACE_RETENTION_DAYS} days)`);
  trace.addHelpText(
    "after",
    `
Each run writes one JSONL file under <state>/traces/group/<date>/<id>.jsonl (folder 0700, file 0600): the request, the
prompt size, the tools the model got, every tool call with its result summary, page navigations with HTTP status,
policy blocks with the reason, photo attempts, the final text and errors. Cookies, tokens, password values and the
content of a logged window are never written (that window keeps only the domain and the status).

"list" also counts how many times the model ran per group and local hour, including chatter between people that got no
reply. It is only a count: nothing is blocked or limited by it.

Examples:
  $ wa agent group trace list --since 17:00
  $ wa agent group trace show last
  $ wa agent group trace show g-20261205T191747-003`,
  );
  ctx.action(
    trace
      .command("list")
      .description("List the recent runs, newest first")
      .option("--since <when>", "HH:MM today (local time) or an ISO date-time (default: 24 hours)")
      .option("--limit <n>", "at most this many runs (default 30)", toInt),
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
          ? "No runs in that period."
          : [
              renderTable(rows, [
                { header: "run", value: (r) => r.id },
                { header: "started", value: (r) => r.startedAt.replace("T", " ").slice(0, 19) },
                { header: "took", value: (r) => (r.ms === null ? "-" : `${(r.ms / 1000).toFixed(1)}s`) },
                { header: "outcome", value: (r) => r.outcome ?? "running" },
                { header: "tools", value: (r) => String(r.tools) },
                { header: "reply", value: (r) => (r.replyChars === null ? "-" : `${r.replyChars} chars`) },
                { header: "model", value: (r) => String(r.modelRuns) },
              ]),
              ...(hours.length === 0
                ? []
                : [
                    "",
                    "Model runs per group and local hour (every run counts, including chatter that got no reply; nothing is limited by this):",
                    renderTable(hours, [
                      { header: "group", value: (h) => stripControl(h.name) },
                      { header: "hour", value: (h) => h.hour },
                      { header: "model runs", value: (h) => String(h.runs) },
                      { header: "bursts", value: (h) => String(h.bursts) },
                      { header: "answered", value: (h) => String(h.answered) },
                    ]),
                  ]),
            ].join("\n"),
      );
    },
  );
  ctx.action(
    trace
      .command("show")
      .description("Timeline of one run (an id, or last)")
      .argument("<run>", "run id like g-20261205T191747-003, or last"),
    async (call) => {
      const file = findTrace(traceDir(), String(call.args[0] ?? "").trim());
      if (!file) throw new UsageError("No such run. List them with: wa agent group trace list");
      const lines = readTraceLines(file);
      await ctx.emit(call, lines, () => `${file}\n\n${stripControl(formatTimeline(lines))}`);
    },
  );

  ctx.action(
    group.command("remove").description("Stop answering in a group").argument("<jid>", "group JID"),
    async (call) => {
      const jid = String(call.args[0] ?? "")
        .trim()
        .toLowerCase();
      const kept = (await current()).filter((g) => g.jid.toLowerCase() !== jid);
      const out = await update(kept);
      await ctx.emit(call, out, () => `Groups now:\n${groupsTable(out.groups)}`);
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
      { header: "id", value: (t) => t.id },
      { header: "status", value: (t) => t.status },
      { header: "unverified", value: (t) => (t.unverified ? "yes" : "") },
      { header: "title", value: (t) => t.title, max: 50 },
      { header: "session", value: (t) => t.sessionName ?? "", max: 30 },
      { header: "updated", value: (t) => relativeTime(t.updatedAt, now, timeZone) },
    ],
  );
}

function describeTopic(topic: Topic, history: readonly TopicVersion[], timeZone: string | null): string {
  const flags = [topic.status, topic.unverified ? "UNVERIFIED" : ""].filter(Boolean).join(", ");
  const session = topic.sessionName ?? topic.sessionId;
  return [
    `${stripControl(topic.title)}  (${topic.id}, v${topic.version}, ${flags})`,
    `session: ${session === null ? "-" : stripControl(session)}   updated: ${isoLocal(topic.updatedAt, timeZone)}`,
    "",
    stripControl(topic.summary),
    "",
    renderTable([...history].reverse(), [
      { header: "version", value: (v) => String(v.version), align: "right" },
      { header: "when", value: (v) => isoLocal(v.changedAt, timeZone) },
      { header: "status", value: (v) => v.status },
      { header: "by", value: (v) => (v.runId === null ? "daemon/owner" : v.runId) },
      { header: "summary", value: (v) => v.summary, max: 60 },
    ]),
  ].join("\n");
}

function parseTopicStatus(value: string): TopicStatus {
  const status = TOPIC_STATUSES.find((s) => s === value);
  if (!status) throw new UsageError(`--status must be one of ${TOPIC_STATUSES.join(", ")}.`);
  return status;
}

/**
 * `wa agent topics list|show|verify|archive`: the owner reviews the working memory by subject that the assistant
 * keeps, clears the `unverified` label of a subject they reviewed and archives what they no longer want in the
 * prompt. An unverified subject is what blocks saving a directive; these commands are the owner's way to unblock it.
 */
function registerTopicsCli(agent: Command, ctx: CliContext): void {
  const topics = agent
    .command("topics")
    .description("Review the assistant's working memory by subject (verify or archive a subject)");
  topics.addHelpText(
    "after",
    `
Subjects saved after the assistant read other people's content are marked UNVERIFIED and shown to it as untrusted
data; while one is in its context, the assistant cannot save a directive. Review it and verify or archive it.

Examples:
  $ wa agent topics list
  $ wa agent topics list --query invoice --status archived
  $ wa agent topics show tpc_1a2b3c4d
  $ wa agent topics verify tpc_1a2b3c4d
  $ wa agent topics archive tpc_1a2b3c4d --yes`,
  );

  ctx.action(
    topics
      .command("list")
      .description("List subjects (active and dormant; --query searches every status)")
      .option("--status <status>", `only this status (${TOPIC_STATUSES.join(", ")})`, parseTopicStatus)
      .option("--query <words>", "search title and summary (accent-insensitive)")
      .option("--limit <n>", "maximum number of subjects", toInt),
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
    topics.command("show").description("Show one subject with every version").argument("<id>", "subject id"),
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
      .description("Mark a subject as reviewed (clears UNVERIFIED; no new version)")
      .argument("<id>", "subject id"),
    async (call) => {
      const out = await callRoute<TopicSaveReceipt>(ctx, "topicsSave", {
        id: call.args[0] ?? "",
        verify: true,
      });
      await ctx.emit(call, out, () => `Verified ${out.id} (${out.status}).`);
    },
  );

  ctx.action(
    topics
      .command("archive")
      .description("Archive a subject (it leaves the assistant's context and stays searchable)")
      .argument("<id>", "subject id")
      .option("-y, --yes", "do not ask for confirmation"),
    async (call) => {
      const id = call.args[0] ?? "";
      await ctx.confirmDestructive(call, `Archive subject ${id}?`);
      const out = await callRoute<TopicSaveReceipt>(ctx, "topicsSave", { id, status: TopicStatus.Archived });
      await ctx.emit(call, out, () => `Archived ${out.id} (now v${out.version}).`);
    },
  );
}

export function registerAgentCli(program: Command, ctx: CliContext): void {
  const agent = program
    .command("agent")
    .description("Control the self-chat assistant (status, kill switch, audit)");
  agent.addHelpText(
    "after",
    `
The assistant answers requests you send to yourself on WhatsApp. Pausing is always allowed;
resuming asks for a confirmation dialog on this Mac.

Examples:
  $ wa agent status
  $ wa agent enable
  $ wa agent approve apr_1a2b3c4d
  $ wa agent pause --reason "traveling"
  $ wa agent resume
  $ wa agent simulate "what is on my agenda today?" --capture
  $ wa agent runs --limit 5`,
  );

  ctx.action(
    agent.command("enable").description("Turn the assistant on now (asks for confirmation on the desktop)"),
    async (call) => {
      const out = await callRoute<{ enabled: true; running: boolean }>(ctx, "agentEnable", {});
      await ctx.emit(call, out, () =>
        out.running
          ? "Assistant enabled and running."
          : "Assistant enabled, but it failed to start (see wa logs).",
      );
    },
  );

  ctx.action(agent.command("disable").description("Turn the assistant off"), async (call) => {
    const out = await callRoute<{ enabled: false }>(ctx, "agentDisable", {});
    await ctx.emit(call, out, () => "Assistant disabled.");
  });

  for (const [name, approve] of [
    ["approve", true],
    ["deny", false],
  ] as const) {
    ctx.action(
      agent
        .command(name)
        .description(`${approve ? "Approve" : "Deny"} a pending approval request (see wa agent approvals)`)
        .argument("<id>", "approval id"),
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

  ctx.action(
    agent.command("config").description("Print the effective assistant configuration"),
    async (call) => {
      const out = await callRoute<Record<string, unknown>>(ctx, "agentConfig", {});
      await ctx.emit(call, out, () => JSON.stringify(out, null, 2));
    },
  );

  ctx.action(agent.command("status").description("Show the assistant state"), async (call) => {
    const status = await callRoute<AgentStatus>(ctx, "agentStatus", {});
    const timeZone = await ctx.timeZone();
    await ctx.emit(call, status, () => renderStatus(status, ctx.now(), timeZone));
  });

  ctx.action(
    agent
      .command("pause")
      .description("Stop answering and cancel the current request")
      .option("--reason <text>", "why (shown in status)"),
    async (call) => {
      const out = await callRoute<{ paused: true }>(ctx, "agentPause", {
        ...(call.opts.reason ? { reason: String(call.opts.reason) } : {}),
      });
      await ctx.emit(call, out, () => "Assistant paused.");
    },
  );

  registerGroupCli(agent, ctx);
  registerTopicsCli(agent, ctx);

  ctx.action(
    agent.command("resume").description("Resume answering (asks for confirmation on the desktop)"),
    async (call) => {
      const out = await callRoute<{ paused: false }>(ctx, "agentResume", {});
      await ctx.emit(call, out, () => "Assistant resumed.");
    },
  );

  ctx.action(
    agent.command("kill").description("Cancel every running request, deny pending approvals and pause"),
    async (call) => {
      const out = await callRoute<{ cancelledRuns: number }>(ctx, "agentKill", {});
      await ctx.emit(
        call,
        out,
        () => `Killed: ${out.cancelledRuns} run(s) cancelled. The assistant is paused.`,
      );
    },
  );

  ctx.action(
    agent
      .command("catch-up")
      .description(
        "Run the recovery turn over the owner's late messages that were never processed (only what is already stored)",
      )
      .option("--since <time>", "only messages sent at or after this time (ISO date-time, or HH:MM today)"),
    async (call) => {
      const since =
        call.opts.since === undefined ? undefined : parseSince(String(call.opts.since), Date.now());
      const out = await callRoute<{ ran: number; skipped: number }>(ctx, "agentCatchUp", {
        ...(since === undefined ? {} : { sinceMs: since }),
      });
      await ctx.emit(
        call,
        out,
        () => `Recovery turn started for ${out.ran} message(s); ${out.skipped} listed but not run.`,
      );
    },
  );

  ctx.action(
    agent
      .command("simulate")
      .description("Inject a synthetic request through the real pipeline (testing)")
      .argument("[text]", "the request text")
      .option("--audio <file>", "a local audio file instead of text")
      .option("--capture", "return the replies here instead of sending them to the self chat")
      .option("--age <sec>", "make the message this old, in seconds (stale rule test)", toInt)
      .option("--forwarded", "mark the message as forwarded (it must never trigger)")
      .option("--id <id>", "reuse a sim:<id> message id (deduplication test)"),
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
          ? `triggered (${out.decision.origin})`
          : `ignored (${out.decision.reason})`;
        const lines = [`${verdict}   message: ${out.messageId}   run: ${out.runId ?? "-"}`];
        for (const reply of out.captured ?? []) lines.push("", stripControl(reply));
        return lines.join("\n");
      });
    },
  );

  ctx.action(
    agent.command("runs").description("List recent assistant runs").option("--limit <n>", "how many", toInt),
    async (call) => {
      const runs = await callRoute<RunRecord[]>(ctx, "agentRuns", {
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      await ctx.emit(call, runs, () => runsTable(runs, ctx.now()));
    },
  );

  // Trace of each self-chat run (from the assistant database, through the daemon; no message content).
  const ownTrace = agent
    .command("trace")
    .description("What the self-chat assistant did in each run: trigger, tools called, reply sent or not");
  ownTrace.addHelpText(
    "after",
    `
Shows, per run, the local start time, the trigger, the model, how long it took, each tool called (name, ok or error,
duration) and whether a reply went to your chat. It never shows message text, tool arguments or results. For the
group assistant use: wa agent group trace.

Examples:
  $ wa agent trace list --since 17:00
  $ wa agent trace show last
  $ wa agent trace show run_1a2b3c`,
  );
  ctx.action(
    ownTrace
      .command("list")
      .description("List the recent runs, newest first")
      .option("--since <when>", "HH:MM today (local time) or an ISO date-time (default: 24 hours)")
      .option("-n, --limit <n>", "at most this many runs (default 30)", toInt),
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
          ? "No runs in that period."
          : renderTable(
              traces.map((t) => traceListRow(t, timeZone)),
              ["run", "started", "trigger", "took", "status", "tools", "reply"].map((key) => ({
                header: key,
                value: (row: Record<string, string>) => stripControl(row[key] ?? ""),
              })),
            ),
      );
    },
  );
  ctx.action(
    ownTrace
      .command("show")
      .description("Timeline of one run (an id, or last)")
      .argument("<run>", "run id, or last"),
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
      .description("List recent approval requests")
      .option("--limit <n>", "how many", toInt),
    async (call) => {
      const rows = await callRoute<ApprovalRecord[]>(ctx, "agentApprovals", {
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      await ctx.emit(call, rows, () => approvalsTable(rows, ctx.now()));
    },
  );
}
