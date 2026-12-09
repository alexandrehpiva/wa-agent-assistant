/**
 * `wa sessions list|search|show|send|new|delegation|continue|cancel` commands. They talk to the daemon through the
 * `sessions*` routes (`DaemonClient.callModule`). Session text is third-party content for the terminal: it is
 * printed without control characters.
 */
import type { Command } from "commander";
import { type CliContext, CommandFailure, UsageError } from "../cli/context.js";
import { relativeTime, renderTable, stripControl } from "../cli/render.js";
import type { SessionSummary } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import {
  type OpenCandidate,
  RECENT_WRITE_MS,
  rankOpenCandidates,
  resumeCommandLine,
  type SessionOpener,
  sessionCwd,
} from "./open-session.js";
import { nodeSessionOpener } from "./open-session-node.js";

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

const toInt = (value: string): number => {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < 0)
    throw new UsageError(t("sessions.cli.expectedNonNegativeInt", { value }));
  return n;
};

const DELEGATED_MODES = ["auto", "readonly", "approve-each"] as const;
type Delegated = (typeof DELEGATED_MODES)[number];

function delegatedOf(value: unknown): Delegated | undefined {
  if (value === undefined) return undefined;
  const found = DELEGATED_MODES.find((m) => m === value);
  if (!found)
    throw new UsageError(t("sessions.cli.delegatedMustBeOneOf", { modes: DELEGATED_MODES.join(", ") }));
  return found;
}

function title(s: SessionSummary): string {
  return s.title ?? s.aiTitle ?? s.firstPrompt ?? t("sessions.cli.untitled");
}

function sessionsTable(sessions: SessionSummary[], now: number): string {
  return renderTable(sessions, [
    { header: "id", value: (s) => s.sessionId },
    { header: t("sessions.cli.table.project"), value: (s) => s.projectDir, max: 36 },
    { header: t("sessions.cli.table.title"), value: (s) => title(s), max: 50 },
    { header: t("sessions.cli.table.kind"), value: (s) => s.kind },
    { header: t("sessions.cli.table.updated"), value: (s) => relativeTime(s.mtimeMs, now) },
  ]);
}

/** `accepted` response of the send and create routes (the result arrives later as a message). */
interface AcceptedOut {
  accepted: true;
  delegationId: string;
  idempotencyKey: string;
  state: string;
  phrase: string;
  duplicate: boolean;
  sessionId: string;
  sessionCode: string;
  sessionName: string;
}

/** A visible session with the requested name already exists; nothing was created. */
interface ExistingSessionOut {
  status: "existing_session";
  sessionId: string;
}

function acceptedText(out: AcceptedOut): string {
  return [
    out.duplicate
      ? t("sessions.cli.acceptedDuplicate", { delegationId: out.delegationId })
      : t("sessions.cli.acceptedLine", { delegationId: out.delegationId }),
    t("sessions.cli.stateLine", { state: out.state }),
    t("sessions.cli.acceptedSessionLine", {
      sessionId: out.sessionId,
      sessionCode: out.sessionCode,
      name: stripControl(out.sessionName),
    }),
    out.phrase,
    t("sessions.cli.followWithLine", { delegationId: out.delegationId }),
    t("sessions.cli.takeBackLine", { sessionId: out.sessionId }),
  ].join("\n");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The daemon returns at most this many per listing. */
const OPEN_LIST_LIMIT = 100;

function candidateLine(c: OpenCandidate, index: number, now: number): string {
  return `${index + 1}. ${c.name ?? t("sessions.cli.unnamed")}  ·  ${relativeTime(c.session.mtimeMs, now)}  ·  ${sessionCwd(c.session)}  ·  ${c.session.sessionId}`;
}

async function findOpenCandidates(ctx: CliContext, query: string): Promise<OpenCandidate[]> {
  const listed = (input: Record<string, unknown>) =>
    callRoute<{ sessions: SessionSummary[] }>(ctx, "sessionsList", { ...input, limit: OPEN_LIST_LIMIT });
  if (UUID.test(query)) return rankOpenCandidates(query, (await listed({})).sessions);
  const direct = rankOpenCandidates(query, (await listed({ query })).sessions);
  if (direct.length > 0) return direct;
  // The daemon search matches a contiguous snippet: a differently worded or unaccented query misses. Fall back to the recent ones, by name only.
  return rankOpenCandidates(query, (await listed({})).sessions).filter((c) => c.match !== "prompt");
}

export function createSessionsCliRegistrar(opener: SessionOpener) {
  return (program: Command, ctx: CliContext): void => registerSessionsCommands(program, ctx, opener);
}

export const registerSessionsCli = createSessionsCliRegistrar(nodeSessionOpener);

function registerSessionsCommands(program: Command, ctx: CliContext, opener: SessionOpener): void {
  const sessions = program.command("sessions").description(t("sessions.cli.description"));
  sessions.addHelpText(
    "after",
    `
${t("sessions.cli.help.intro")}
  $ wa sessions list --query billing
  $ wa sessions open "pesquisa hd"
  $ wa sessions search "retry policy"
  $ wa sessions show 8f3c1d2e-0000-4000-8000-000000000000 --max-chars 4000
  $ wa sessions send 8f3c1d2e-0000-4000-8000-000000000000 "summarize the open TODOs" --fork
  $ wa sessions new ~/Projects/demo "scaffold a README" --name demo-readme
  $ wa sessions delegation delegation-1f3c...
  $ wa sessions continue delegation-1f3c... --force
  $ wa sessions cancel delegation-1f3c...

${t("sessions.cli.help.footer")}`,
  );

  ctx.action(
    sessions
      .command("list")
      .description(t("sessions.cli.list.description"))
      .option("--project <dir>", t("sessions.cli.projectOption"))
      .option("--query <text>", t("sessions.cli.list.queryOption"))
      .option("--limit <n>", t("sessions.cli.limitOption"), toInt),
    async (call) => {
      const out = await callRoute<{ sessions: SessionSummary[] }>(ctx, "sessionsList", {
        ...(call.opts.project ? { project: String(call.opts.project) } : {}),
        ...(call.opts.query ? { query: String(call.opts.query) } : {}),
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      await ctx.emit(call, out, () => sessionsTable(out.sessions, ctx.now()));
    },
  );

  ctx.action(
    sessions
      .command("open")
      .description(t("sessions.cli.open.description"))
      .argument("<name...>", t("sessions.cli.open.nameArg"))
      .option("--pick <n>", t("sessions.cli.open.pickOption"), toInt)
      .option("--print", t("sessions.cli.open.printOption"))
      .option("--force", t("sessions.cli.open.forceOption")),
    async (call) => {
      const query = call.args.join(" ").trim();
      if (query.length < 2) throw new UsageError(t("sessions.cli.open.nameTooShort"));
      const candidates = await findOpenCandidates(ctx, query);
      if (candidates.length === 0) {
        throw new UsageError(t("sessions.cli.open.noMatch", { query }), t("sessions.cli.open.seeList"));
      }
      const now = ctx.now();
      let chosen: OpenCandidate | undefined;
      if (candidates.length === 1) chosen = candidates[0];
      else if (Number.isInteger(call.opts.pick)) {
        chosen = candidates[call.opts.pick - 1];
        if (!chosen) throw new UsageError(t("sessions.cli.open.pickRange", { count: candidates.length }));
      } else {
        const list = candidates.map((c, i) => candidateLine(c, i, now)).join("\n");
        if (call.json || call.opts.print || !ctx.deps.io.interactive) {
          if (call.json) {
            await ctx.emit(call, { status: "several", candidates }, () => list);
            return;
          }
          ctx.warn(list);
          throw new UsageError(
            t("sessions.cli.open.severalMatch", { count: candidates.length, query }),
            t("sessions.cli.open.repeatWithPick"),
          );
        }
        ctx.warn(list);
        const n = await opener.askNumber(t("sessions.cli.open.askWhichOne", { count: candidates.length }));
        chosen = n === null ? undefined : candidates[n - 1];
        if (!chosen) throw new UsageError(t("sessions.cli.open.notOpened"));
      }
      if (!chosen) throw new UsageError(t("sessions.cli.open.notOpened"));
      const { session, name } = chosen;
      const cwd = sessionCwd(session);
      const command = resumeCommandLine(session);
      if (call.json || call.opts.print) {
        await ctx.emit(
          call,
          { status: "found", sessionId: session.sessionId, name, cwd, command },
          () => command,
        );
        return;
      }
      if (!opener.dirExists(cwd)) {
        throw new CommandFailure(t("sessions.cli.open.folderMissing", { cwd }));
      }
      if (now - session.mtimeMs < RECENT_WRITE_MS && !call.opts.force) {
        const question = t("sessions.cli.open.recentWrite", {
          name: name ?? session.sessionId,
          ago: relativeTime(session.mtimeMs, now),
        });
        if (!ctx.deps.io.interactive) throw new UsageError(question, t("sessions.cli.open.repeatWithForce"));
        if (!(await ctx.deps.io.confirm(question))) throw new UsageError(t("sessions.cli.open.notOpened"));
      }
      ctx.warn(
        t("sessions.cli.open.opening", {
          name: name ?? t("sessions.cli.unnamed"),
          sessionId: session.sessionId,
          cwd,
        }),
      );
      const code = await opener.launch({ cwd, sessionId: session.sessionId });
      if (code !== 0) throw new CommandFailure(t("sessions.cli.open.claudeExited", { code }));
    },
  );

  ctx.action(
    sessions
      .command("search")
      .description(t("sessions.cli.search.description"))
      .argument("<query>", t("sessions.cli.search.queryArg"))
      .option("--project <dir>", t("sessions.cli.projectOption"))
      .option("--limit <n>", t("sessions.cli.limitOption"), toInt),
    async (call) => {
      const out = await callRoute<{ results: { session: SessionSummary; snippets: string[] }[] }>(
        ctx,
        "sessionsSearch",
        {
          query: call.args[0] ?? "",
          ...(call.opts.project ? { project: String(call.opts.project) } : {}),
          ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
        },
      );
      await ctx.emit(call, out, () => {
        if (out.results.length === 0) return t("sessions.cli.search.none");
        return out.results
          .map((r) =>
            [
              `${r.session.sessionId}  ${stripControl(title(r.session))}`,
              ...r.snippets.map((s) => `  ${stripControl(s)}`),
            ].join("\n"),
          )
          .join("\n\n");
      });
    },
  );

  ctx.action(
    sessions
      .command("show")
      .description(t("sessions.cli.show.description"))
      .argument("<id>", t("sessions.cli.sessionIdArg"))
      .option("--from-turn <n>", t("sessions.cli.show.fromTurnOption"), toInt)
      .option("--max-chars <n>", t("sessions.cli.show.maxCharsOption"), toInt)
      .option("--tool-results", t("sessions.cli.show.toolResultsOption")),
    async (call) => {
      const out = await callRoute<{
        turns: { role: "user" | "assistant"; at: number | null; text: string }[];
        truncated: boolean;
      }>(ctx, "sessionsRead", {
        sessionId: call.args[0] ?? "",
        ...(Number.isInteger(call.opts.fromTurn) ? { fromTurn: call.opts.fromTurn } : {}),
        ...(Number.isInteger(call.opts.maxChars) ? { maxChars: call.opts.maxChars } : {}),
        ...(call.opts.toolResults ? { includeToolResults: true } : {}),
      });
      await ctx.emit(call, out, () => {
        const lines = out.turns.map((t) => `[${t.role}] ${stripControl(t.text)}`);
        if (out.truncated) lines.push("", t("sessions.cli.show.truncated"));
        return lines.join("\n\n");
      });
    },
  );

  ctx.action(
    sessions
      .command("send")
      .description(t("sessions.cli.send.description"))
      .argument("<id>", t("sessions.cli.sessionIdArg"))
      .argument("<text>", t("sessions.cli.send.textArg"))
      .option("--fork", t("sessions.cli.send.forkOption"))
      .option("--delegated <mode>", t("sessions.cli.send.delegatedOption"))
      .option("--key <idempotency-key>", t("sessions.cli.send.keyOption")),
    async (call) => {
      const raw = call.args[1] ?? "";
      const text = raw === "-" ? (await ctx.deps.io.readStdin()).replace(/\n$/, "") : raw;
      if (!text) throw new UsageError(t("sessions.cli.send.noText"));
      const out = await callRoute<AcceptedOut | { text: string; sessionId: string }>(ctx, "sessionsSend", {
        sessionId: call.args[0] ?? "",
        text,
        mode: call.opts.fork ? "fork" : "resume",
        delegated: delegatedOf(call.opts.delegated),
        ...(call.opts.key ? { idempotencyKey: String(call.opts.key) } : {}),
      });
      await ctx.emit(call, out, () =>
        "accepted" in out
          ? acceptedText(out)
          : `${stripControl(out.text)}\n\n${t("sessions.cli.send.sessionFooter", { sessionId: out.sessionId })}`,
      );
    },
  );

  ctx.action(
    sessions
      .command("new")
      .description(t("sessions.cli.new.description"))
      .argument("<projectDir>", t("sessions.cli.new.projectDirArg"))
      .argument("<prompt>", t("sessions.cli.new.promptArg"))
      .option("--name <name>", t("sessions.cli.new.nameOption"))
      .option("--delegated <mode>", t("sessions.cli.new.delegatedOption"))
      .option("--key <idempotency-key>", t("sessions.cli.new.keyOption"))
      .option("--allow-same-name", t("sessions.cli.new.allowSameNameOption")),
    async (call) => {
      const raw = call.args[1] ?? "";
      const prompt = raw === "-" ? (await ctx.deps.io.readStdin()).replace(/\n$/, "") : raw;
      if (!prompt) throw new UsageError(t("sessions.cli.new.noPrompt"));
      const out = await callRoute<
        | AcceptedOut
        | ExistingSessionOut
        | { sessionId: string; name: string | null; resumeHint: string; text: string }
      >(ctx, "sessionsCreate", {
        projectDir: call.args[0] ?? "",
        prompt,
        ...(call.opts.name ? { name: String(call.opts.name) } : {}),
        delegated: delegatedOf(call.opts.delegated),
        ...(call.opts.key ? { idempotencyKey: String(call.opts.key) } : {}),
        ...(call.opts.allowSameName ? { allowSameName: true } : {}),
      });
      await ctx.emit(call, out, () =>
        "status" in out
          ? t("sessions.cli.new.alreadyNamed", { sessionId: out.sessionId })
          : "accepted" in out
            ? acceptedText(out)
            : `${stripControl(out.text)}\n\n${t("sessions.cli.new.resumeWith", { resumeHint: out.resumeHint })}`,
      );
    },
  );

  ctx.action(
    sessions
      .command("delegation")
      .description(t("sessions.cli.delegation.description"))
      .argument("<delegationId>", t("sessions.cli.delegation.idArg")),
    async (call) => {
      const out = await callRoute<{
        delegationId: string;
        state: string;
        phrase: string;
        failureClass: string | null;
        sessionCode: string;
        sessionId: string | null;
        liveOverride: boolean;
        costUsd: number | null;
        queuedAt: number | null;
        endedAt: number | null;
        resultRelayedAt: number | null;
      }>(ctx, "sessionsDelegation", { delegationId: call.args[0] ?? "" });
      await ctx.emit(call, out, () =>
        [
          t("sessions.cli.delegation.line", { delegationId: out.delegationId }),
          `${t("sessions.cli.stateLine", { state: out.state })}${out.failureClass ? ` (${out.failureClass})` : ""}`,
          t("sessions.cli.delegation.sessionLine", {
            sessionId: out.sessionId ?? "-",
            sessionCode: out.sessionCode,
          }),
          ...(out.liveOverride ? [t("sessions.cli.delegation.continuedWhileOpen")] : []),
          ...(out.costUsd === null
            ? []
            : [t("sessions.cli.delegation.cost", { amount: out.costUsd.toFixed(2) })]),
          ...(out.endedAt === null
            ? []
            : [t("sessions.cli.delegation.ended", { ago: relativeTime(out.endedAt, ctx.now()) })]),
          ...(out.resultRelayedAt === null
            ? []
            : [
                t("sessions.cli.delegation.resultDelivered", {
                  ago: relativeTime(out.resultRelayedAt, ctx.now()),
                }),
              ]),
          out.phrase,
        ].join("\n"),
      );
    },
  );

  ctx.action(
    sessions
      .command("continue")
      .description(t("sessions.cli.continue.description"))
      .argument("<delegationId>", t("sessions.cli.continue.idArg"))
      .option("--force", t("sessions.cli.continue.forceOption")),
    async (call) => {
      const out = await callRoute<AcceptedOut>(ctx, "sessionsContinue", {
        delegationId: call.args[0] ?? "",
        answer: call.opts.force ? "force" : "ready",
      });
      await ctx.emit(call, out, () => acceptedText(out));
    },
  );

  ctx.action(
    sessions
      .command("cancel")
      .description(t("sessions.cli.cancel.description"))
      .argument("<delegationId>", t("sessions.cli.delegationIdArg")),
    async (call) => {
      const out = await callRoute<{ delegationId: string; cancelled: boolean }>(ctx, "sessionsCancel", {
        delegationId: call.args[0] ?? "",
      });
      await ctx.emit(call, out, () =>
        out.cancelled
          ? t("sessions.cli.cancel.cancelled", { delegationId: out.delegationId })
          : t("sessions.cli.cancel.nothingToCancel", { delegationId: out.delegationId }),
      );
    },
  );
}
