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
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`Expected a non-negative integer, got "${value}".`);
  return n;
};

const DELEGATED_MODES = ["auto", "readonly", "approve-each"] as const;
type Delegated = (typeof DELEGATED_MODES)[number];

function delegatedOf(value: unknown): Delegated | undefined {
  if (value === undefined) return undefined;
  const found = DELEGATED_MODES.find((m) => m === value);
  if (!found) throw new UsageError(`--delegated must be one of: ${DELEGATED_MODES.join(", ")}.`);
  return found;
}

function title(s: SessionSummary): string {
  return s.title ?? s.aiTitle ?? s.firstPrompt ?? "(untitled)";
}

function sessionsTable(sessions: SessionSummary[], now: number): string {
  return renderTable(sessions, [
    { header: "id", value: (s) => s.sessionId },
    { header: "project", value: (s) => s.projectDir, max: 36 },
    { header: "title", value: (s) => title(s), max: 50 },
    { header: "kind", value: (s) => s.kind },
    { header: "updated", value: (s) => relativeTime(s.mtimeMs, now) },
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
    `accepted: ${out.delegationId}${out.duplicate ? " (same request as before; nothing new started)" : ""}`,
    `state: ${out.state}`,
    `session: ${out.sessionId} (${out.sessionCode}) ${stripControl(out.sessionName)}`,
    out.phrase,
    `follow with: wa sessions delegation ${out.delegationId}`,
    `take it back with: claude --resume ${out.sessionId}`,
  ].join("\n");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The daemon returns at most this many per listing. */
const OPEN_LIST_LIMIT = 100;

function candidateLine(c: OpenCandidate, index: number, now: number): string {
  return `${index + 1}. ${c.name ?? "(unnamed)"}  ·  ${relativeTime(c.session.mtimeMs, now)}  ·  ${sessionCwd(c.session)}  ·  ${c.session.sessionId}`;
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
  const sessions = program
    .command("sessions")
    .description("Search, read and delegate to your Claude Code sessions");
  sessions.addHelpText(
    "after",
    `
Delegated runs follow assistant.sessions.delegatedMode (default auto: a normal session with full tools,
bypass only through an authenticator unlock). --delegated readonly can only read; approve-each asks you on
WhatsApp for every write or command. The assistant's own sessions are never listed.

Examples:
  $ wa sessions list --query billing
  $ wa sessions open "pesquisa hd"
  $ wa sessions search "retry policy"
  $ wa sessions show 8f3c1d2e-0000-4000-8000-000000000000 --max-chars 4000
  $ wa sessions send 8f3c1d2e-0000-4000-8000-000000000000 "summarize the open TODOs" --fork
  $ wa sessions new ~/Projects/demo "scaffold a README" --name demo-readme
  $ wa sessions delegation delegation-1f3c...
  $ wa sessions continue delegation-1f3c... --force
  $ wa sessions cancel delegation-1f3c...

send and new return at once ("accepted"); the result is delivered to your chat when the run ends.`,
  );

  ctx.action(
    sessions
      .command("list")
      .description("List sessions (most recent first)")
      .option("--project <dir>", "only this project directory")
      .option("--query <text>", "filter by title or prompt text")
      .option("--limit <n>", "maximum number of sessions", toInt),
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
      .description(
        "Open a session in this terminal by its name or id (claude --resume in its folder, including the ones the assistant created)",
      )
      .argument("<name...>", "the session name, part of it, or its id")
      .option("--pick <n>", "when several sessions match, open the n-th of the list", toInt)
      .option("--print", "only print the command that opens it")
      .option(
        "--force",
        "open even if the session was written in the last 2 minutes (it may still be running)",
      ),
    async (call) => {
      const query = call.args.join(" ").trim();
      if (query.length < 2) throw new UsageError("Give the session name (2 characters or more) or its id.");
      const candidates = await findOpenCandidates(ctx, query);
      if (candidates.length === 0) {
        throw new UsageError(`No session matches "${query}".`, "See them with `wa sessions list`.");
      }
      const now = ctx.now();
      let chosen: OpenCandidate | undefined;
      if (candidates.length === 1) chosen = candidates[0];
      else if (Number.isInteger(call.opts.pick)) {
        chosen = candidates[call.opts.pick - 1];
        if (!chosen) throw new UsageError(`--pick must be between 1 and ${candidates.length}.`);
      } else {
        const list = candidates.map((c, i) => candidateLine(c, i, now)).join("\n");
        if (call.json || call.opts.print || !ctx.deps.io.interactive) {
          if (call.json) {
            await ctx.emit(call, { status: "several", candidates }, () => list);
            return;
          }
          ctx.warn(list);
          throw new UsageError(
            `${candidates.length} sessions match "${query}".`,
            "Repeat with --pick <n> or with the session id.",
          );
        }
        ctx.warn(list);
        const n = await opener.askNumber(`Which one to open (1-${candidates.length})? `);
        chosen = n === null ? undefined : candidates[n - 1];
        if (!chosen) throw new UsageError("No session opened.");
      }
      if (!chosen) throw new UsageError("No session opened.");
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
        throw new CommandFailure(`The folder of this session no longer exists: ${cwd}`);
      }
      if (now - session.mtimeMs < RECENT_WRITE_MS && !call.opts.force) {
        const question = `"${name ?? session.sessionId}" was written ${relativeTime(session.mtimeMs, now)}; it may still be running. Open anyway?`;
        if (!ctx.deps.io.interactive)
          throw new UsageError(question, "Repeat with --force to open it anyway.");
        if (!(await ctx.deps.io.confirm(question))) throw new UsageError("No session opened.");
      }
      ctx.warn(`Opening "${name ?? "(unnamed)"}" (${session.sessionId}) in ${cwd}`);
      const code = await opener.launch({ cwd, sessionId: session.sessionId });
      if (code !== 0) throw new CommandFailure(`claude exited with code ${code}.`);
    },
  );

  ctx.action(
    sessions
      .command("search")
      .description("Search the text of session turns")
      .argument("<query>", "words to look for (2 characters or more)")
      .option("--project <dir>", "only this project directory")
      .option("--limit <n>", "maximum number of sessions", toInt),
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
        if (out.results.length === 0) return "(none)";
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
      .description("Read the turns of one session")
      .argument("<id>", "session id")
      .option("--from-turn <n>", "start at this turn", toInt)
      .option("--max-chars <n>", "limit the amount of text", toInt)
      .option("--tool-results", "include tool results"),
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
        if (out.truncated) lines.push("", "(truncated; use --from-turn or --max-chars to read more)");
        return lines.join("\n\n");
      });
    },
  );

  ctx.action(
    sessions
      .command("send")
      .description("Delegate a message to an existing session (restricted headless run)")
      .argument("<id>", "session id")
      .argument("<text>", "the message ('-' reads stdin)")
      .option("--fork", "run on a fork of the session instead of resuming it")
      .option(
        "--delegated <mode>",
        `auto (default, set by assistant.sessions.delegatedMode), readonly or approve-each`,
      )
      .option("--key <idempotency-key>", "repeat the same key after a timeout to avoid a duplicate send"),
    async (call) => {
      const raw = call.args[1] ?? "";
      const text = raw === "-" ? (await ctx.deps.io.readStdin()).replace(/\n$/, "") : raw;
      if (!text) throw new UsageError("No message text.");
      const out = await callRoute<AcceptedOut | { text: string; sessionId: string }>(ctx, "sessionsSend", {
        sessionId: call.args[0] ?? "",
        text,
        mode: call.opts.fork ? "fork" : "resume",
        delegated: delegatedOf(call.opts.delegated),
        ...(call.opts.key ? { idempotencyKey: String(call.opts.key) } : {}),
      });
      await ctx.emit(call, out, () =>
        "accepted" in out ? acceptedText(out) : `${stripControl(out.text)}\n\nsession: ${out.sessionId}`,
      );
    },
  );

  ctx.action(
    sessions
      .command("new")
      .description("Start a new session in a project directory (restricted headless run)")
      .argument("<projectDir>", "absolute project directory")
      .argument("<prompt>", "the first prompt ('-' reads stdin)")
      .option("--name <name>", "session name")
      .option("--delegated <mode>", "auto (default), readonly or approve-each")
      .option("--key <idempotency-key>", "repeat the same key after a timeout to avoid a duplicate")
      .option("--allow-same-name", "create even if a visible session already has this name"),
    async (call) => {
      const raw = call.args[1] ?? "";
      const prompt = raw === "-" ? (await ctx.deps.io.readStdin()).replace(/\n$/, "") : raw;
      if (!prompt) throw new UsageError("No prompt text.");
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
          ? `not created: session ${out.sessionId} already has this name; use it, or pass --allow-same-name`
          : "accepted" in out
            ? acceptedText(out)
            : `${stripControl(out.text)}\n\nresume with: ${out.resumeHint}`,
      );
    },
  );

  ctx.action(
    sessions
      .command("delegation")
      .description("Show the state of a delegation (send or new)")
      .argument("<delegationId>", "delegation id returned by send or new"),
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
          `delegation: ${out.delegationId}`,
          `state: ${out.state}${out.failureClass ? ` (${out.failureClass})` : ""}`,
          `session: ${out.sessionId ?? "-"} (${out.sessionCode})`,
          ...(out.liveOverride ? ["continued while the session looked open on the computer"] : []),
          ...(out.costUsd === null ? [] : [`cost: US$ ${out.costUsd.toFixed(2)}`]),
          ...(out.endedAt === null ? [] : [`ended: ${relativeTime(out.endedAt, ctx.now())}`]),
          ...(out.resultRelayedAt === null
            ? []
            : [`result delivered: ${relativeTime(out.resultRelayedAt, ctx.now())}`]),
          out.phrase,
        ].join("\n"),
      );
    },
  );

  ctx.action(
    sessions
      .command("continue")
      .description("Answer the hand-off question of a delegation waiting for you to close the session")
      .argument("<delegationId>", "delegation id in awaiting_handoff")
      .option("--force", "continue even though the session looks open on the computer ('continue anyway')"),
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
      .description("Cancel a running or waiting delegation (kills its process group)")
      .argument("<delegationId>", "delegation id"),
    async (call) => {
      const out = await callRoute<{ delegationId: string; cancelled: boolean }>(ctx, "sessionsCancel", {
        delegationId: call.args[0] ?? "",
      });
      await ctx.emit(call, out, () =>
        out.cancelled ? `cancelled: ${out.delegationId}` : `nothing to cancel for ${out.delegationId}`,
      );
    },
  );
}
