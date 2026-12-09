/**
 * Watch composition in the daemon: the store in `agent.sqlite`, the service, the trigger engine and the real
 * ports (messages from the database, transcription, session reading, files inside the roots, tool-less execution
 * through the pipeline, delivery to the own chat). No port here sends anything to third parties.
 */
import { stat } from "node:fs/promises";
import type { AgentPipeline } from "../agent/pipeline.js";
import type { Clock, InboundListener, SelfChatSender } from "../core/agent-ports.js";
import type { WaApi } from "../core/api.js";
import type { SqlDatabase } from "../core/sql.js";
import type { Message } from "../core/types.js";
import { WaError } from "../core/types.js";
import { SessionScope } from "../sessions/scope.js";
import {
  bindWatch,
  matchWatchChat,
  runWatchAction,
  SqliteWatchStore,
  type WatchActionPorts,
  type WatchCardAnswer,
  type WatchCardBrief,
  WatchEngine,
  WatchService,
} from "../watch/index.js";
import { parseTeamsChatRef, TEAMS_REF_PREFIX, teamsChatRef } from "../watch/teams/contract.js";
import { WatchForwardLimiter, type WatchForwardPort } from "../watch/teams/forward.js";
import { type OwnerMessageRef, TeamsReplyCards } from "../watch/teams/reply-cards.js";
import { SqliteTeamsReplyStore } from "../watch/teams/reply-store.js";
import { redraftTeamsReply } from "../watch/teams/reply-suggest.js";
import {
  LazyTeamsClient,
  type TeamsCommandSource,
  TeamsSourceManager,
  type TeamsSourceManagerDeps,
} from "../watch/teams/source-manager.js";
import type { WatchForwardDelivery } from "./watch-forward.js";

export interface WatchPartsDeps {
  db: SqlDatabase;
  clock: Clock;
  host: WaApi & {
    onInbound(listener: InboundListener): () => void;
    selfJid(): string | null;
    /** LID and profile name of the account (mention of the owner in groups). */
    selfLid?(): string | null;
    selfName?(): string | null;
  };
  pipeline: () => AgentPipeline | null;
  /** The owner's literal text in the run's turn (kept by the conversation thread). */
  ownerTurnText?: (runId: string) => string | null;
  /** Delivery to the own chat (`notice` purpose). */
  sendSelf(text: string): Promise<void>;
  /**
   * Send to the own chat with a pre-assigned id (the Teams reply card needs the id and the instant for the quote and
   * the ordering) and the daemon's last output before an owner message. Absent = a Teams watch with
   * `suggest_reply` only notifies (without a card, nothing can go out).
   */
  cards?: {
    sender: Pick<SelfChatSender, "sendSelfText">;
    lastSelfOutputBefore(owner: OwnerMessageRef): string | null;
  };
  sessions: {
    read(q: { sessionId: string; lastTurns: number; maxChars: number }): Promise<{
      turns: { role: "user" | "assistant"; text: string }[];
    }>;
    resolve(query: string): Promise<{ status: string; id?: string; name?: string }>;
    nameOf(sessionId: string): string | null;
  };
  transcribe: () =>
    | ((
        message: Message,
        signal: AbortSignal,
      ) => Promise<{ text: string; durationMs: number; language: string | null }>)
    | null;
  scope: { roots: readonly string[]; denyPatterns: readonly string[]; home: string };
  audioLanguage: string | null;
  /**
   * Teams source: configured path of the `teams` CLI (`null` = look in PATH and the usual folders) and, in tests,
   * the environment, the home folder and the runner timings. Absent = look it up, with the home folder of `scope.home`.
   */
  teams?: {
    command?: string | null;
    env?: NodeJS.ProcessEnv;
    runnerOptions?: TeamsSourceManagerDeps["runnerOptions"];
  };
  /**
   * Delivery to the work session's inbox (enabled when the sessions inbox is enabled); `null` or absent =
   * nothing is forwarded and the owner is told in one line.
   */
  forwardToSession?: () => WatchForwardDelivery | null;
  /** Cap on the evaluation of the work request in ms (tests); absent = 60 s. */
  forwardTimeoutMs?: number;
  logger: {
    debug(obj: object | string, msg?: string): void;
    info(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
    error(obj: object | string, msg?: string): void;
  };
}

export interface WatchParts {
  service: WatchService;
  engine: WatchEngine;
  /** Exact chat commands and numeric answer to the card (no model). */
  matchChat(text: string): (() => Promise<string>) | null;
  /** Open watch card, without third-party text (for the card interpreter). */
  pendingCard(): WatchCardBrief | null;
  /** Applies the interpreted answer, validated by structure (open card id, choices). */
  answerCard(id: string, answer: WatchCardAnswer): { ok: boolean; text: string };
  /** Teams readers running per account (for the daemon's `wa doctor` and for tests). */
  teamsSource: TeamsSourceManager;
  /** Approval cards of the Teams reply; `null` without `cards` in the dependencies. */
  teamsReplies: TeamsReplyCards | null;
  start(): Promise<void>;
  /** The engine stops immediately; the promise resolves when the Teams children have also exited. */
  stop(): Promise<void>;
}

const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** Page of the scheduled summary: the most recent messages of the period suffice for the count and the bundle. */
const DIGEST_PAGE = 200;
const DIGEST_MAX_PAGES = 10;

/** Numeric part of a JID ("5511...@s.whatsapp.net", "8800...@lid"). */
function userDigits(jid: string | null | undefined): string | null {
  const user = jid?.split("@")[0]?.split(":")[0] ?? "";
  return /^\d{6,}$/.test(user) ? user : null;
}
const JID = /^[0-9]{6,20}@s\.whatsapp\.net$|^[0-9-]{6,40}@g\.us$/;

export function createWatchParts(deps: WatchPartsDeps): WatchParts {
  const store = new SqliteWatchStore(deps.db);
  const scope = new SessionScope({
    roots: deps.scope.roots,
    denyPatterns: deps.scope.denyPatterns,
    home: deps.scope.home,
  });
  const pathAllowed = async (path: string): Promise<boolean> => {
    if (deps.scope.roots.length === 0 || !path.startsWith("/")) return false;
    if (!(await stat(path).catch(() => null))) return false;
    return (await scope.allowsRead(path)) && !scope.isDenied(path);
  };

  const ports: WatchActionPorts = {
    now: () => deps.clock.now(),
    // Teams read failure at trigger time: only the code goes to the log, never the text.
    logger: deps.logger,
    send: (text) => deps.sendSelf(text),
    listMessages: async ({ chat, limit, fromMe, before }) =>
      (
        await deps.host.listMessages({
          chat,
          limit,
          ...(fromMe !== undefined ? { fromMe } : {}),
          ...(before !== undefined ? { before } : {}),
        })
      ).items,
    transcribe: async (message) => {
      const fn = deps.transcribe();
      if (!fn) return null;
      return fn(message, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS));
    },
    readSession: async (sessionId, maxChars) => {
      const read = await deps.sessions.read({ sessionId, lastTurns: 4, maxChars });
      const text = read.turns
        .map((t) => `${t.role === "user" ? "request" : "session"}: ${t.text}`)
        .join("\n\n");
      return { name: deps.sessions.nameOf(sessionId) ?? "session", text };
    },
    fileScope: () => ({ roots: deps.scope.roots, isDenied: (p) => scope.isDenied(p) }),
    audioLanguage: deps.audioLanguage,
    runner: {
      run: async (prompt, options) => {
        const pipeline = deps.pipeline();
        if (!pipeline) return { ok: false, text: "", runId: null };
        // Tainted run (reads third parties), no tools, text returned to the daemon (never directly to the owner).
        const handle = pipeline.startDetached({
          prompt,
          kind: "watch_fire",
          tainted: true,
          returnText: true,
          noTools: true,
        });
        // With a cap, a run that exceeds it is cancelled and counts as a failure.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired =
          options?.timeoutMs === undefined
            ? null
            : new Promise<null>((resolve) => {
                timer = setTimeout(() => {
                  handle.cancel();
                  resolve(null);
                }, options.timeoutMs);
                timer.unref?.();
              });
        const outcome = await (expired ? Promise.race([handle.outcome, expired]) : handle.outcome).finally(
          () => clearTimeout(timer),
        );
        if (!outcome) return { ok: false, text: "", runId: handle.runId };
        return { ok: outcome.status === "completed", text: outcome.text ?? "", runId: handle.runId };
      },
    },
  };

  const commandSource: TeamsCommandSource = {
    configured: deps.teams?.command ?? null,
    home: deps.scope.home,
    ...(deps.teams?.env ? { env: deps.teams.env } : {}),
  };
  const teamsClient = new LazyTeamsClient(commandSource, deps.logger);
  ports.teams = teamsClient;
  // The only path that sends to Teams, and only from the owner's answer to an open card.
  const teamsReplies = deps.cards
    ? new TeamsReplyCards({
        store: new SqliteTeamsReplyStore(deps.db),
        sender: deps.cards.sender,
        teams: teamsClient,
        clock: deps.clock,
        lastSelfOutputBefore: deps.cards.lastSelfOutputBefore,
        // The adjustment rereads the chat and runs the same suggestion (tainted, no tools) with the owner's words.
        redraft: (request) =>
          redraftTeamsReply(
            request,
            { job: (id) => store.getJob(id), target: (jobId, chat) => store.target(jobId, chat) },
            teamsChatRef(request.account, request.chatId),
            ports,
          ),
        logger: deps.logger,
      })
    : null;
  if (teamsReplies) ports.teamsReply = { open: (input) => teamsReplies.open(input) };
  // A Teams watch with a work session forwards the request through the inbox (database read-only here).
  const forward: WatchForwardPort = {
    ready: () => (deps.forwardToSession?.() ?? null) !== null,
    deliver: async (request) => {
      const deliver = deps.forwardToSession?.() ?? null;
      return deliver ? deliver(request) : { ok: false, reason: "box_disabled" };
    },
  };
  ports.forward = forward;
  ports.forwardLimit = new WatchForwardLimiter(() => deps.clock.now());
  if (deps.forwardTimeoutMs !== undefined) ports.forwardTimeoutMs = deps.forwardTimeoutMs;
  ports.logger = deps.logger;

  let engine: WatchEngine | null = null;
  let teamsSource: TeamsSourceManager | null = null;
  const service = new WatchService({
    store,
    now: () => deps.clock.now(),
    sendCard: (text) => deps.sendSelf(text),
    poke: () => {
      void engine?.poke();
      void teamsSource?.reconcile();
    },
    proposalPorts: {
      listAliases: () => deps.host.listAliases(),
      searchContacts: (query) => deps.host.searchContacts({ query, limit: 5 }),
      listGroups: (query) => deps.host.listGroups({ query, limit: 5 }),
      resolveSession: async (query) => {
        const r = await deps.sessions.resolve(query);
        return r.status === "found" && r.id && r.name ? { id: r.id, name: r.name } : null;
      },
      pathAllowed,
    },
  });
  engine = new WatchEngine({
    store,
    clock: deps.clock,
    host: deps.host,
    act: (input) => runWatchAction(input, ports),
    // The automatic pause after failures (the engine changes the state and notifies) also shuts down the reader left without a watch.
    say: async (text) => {
      try {
        await deps.sendSelf(text);
      } finally {
        void teamsSource?.reconcile();
      }
    },
    isPaused: () => deps.pipeline()?.isPaused() ?? false,
    owner: () => {
      const ids = [userDigits(deps.host.selfJid()), userDigits(deps.host.selfLid?.())].filter(
        (d): d is string => d !== null,
      );
      // The first name of the account profile ("Ana"); nicknames come from each watch.
      const first = deps.host.selfName?.()?.trim().split(/\s+/)[0] ?? "";
      return { ids, names: [...first].length >= 3 ? [first] : [] };
    },
    isOwnMessage: async (chat, id) => {
      const found = await deps.host
        .getMessageContext({ chat, messageId: id, before: 0, after: 0 })
        .catch(() => [] as Message[]);
      return found.some((m) => m.id === id && m.fromMe);
    },
    digestRange: async (chat, since, until) => {
      // Local database, pages from newest to oldest; counts everything in the period (up to a high cap).
      const items: Message[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < DIGEST_MAX_PAGES; page++) {
        const result = await deps.host.listMessages({
          chat,
          after: since,
          limit: DIGEST_PAGE,
          fromMe: false,
          ...(cursor ? { cursor } : {}),
        });
        items.push(...result.items.filter((m) => m.timestamp > since && m.timestamp <= until && !m.fromMe));
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      if (items.length === 0) return null;
      const bySeq = [...items].sort((a, b) => a.seq - b.seq);
      return {
        firstSeq: (bySeq[0] as Message).seq,
        lastSeq: (bySeq.at(-1) as Message).seq,
        count: items.length,
        firstAt: Math.min(...items.map((m) => m.timestamp)),
        lastAt: Math.max(...items.map((m) => m.timestamp)),
      };
    },
    logger: deps.logger,
  });
  const running = engine;
  const source = new TeamsSourceManager({
    store,
    ingest: (batch) => running.ingestTeamsBatch(batch),
    sendSelf: (text) => deps.sendSelf(text),
    command: commandSource,
    logger: deps.logger,
    ...(deps.teams?.runnerOptions ? { runnerOptions: deps.teams.runnerOptions } : {}),
  });
  teamsSource = source;

  bindWatch({
    service,
    runContext: (runId) => deps.pipeline()?.runContext(runId) ?? null,
    ownerTurnText: (runId) => deps.ownerTurnText?.(runId) ?? null,
    markRunTainted: (runId) => deps.pipeline()?.markRunTainted(runId),
    pathAllowed,
    resolveSession: async (query) => {
      const r = await deps.sessions.resolve(query);
      return r.status === "found" && r.id && r.name ? { id: r.id, name: r.name } : null;
    },
    teams: teamsClient,
    resolveChatRef: async (ref) => {
      const trimmed = ref.trim();
      if (JID.test(trimmed)) return trimmed;
      // Teams chat: `teams:<account>:<chatId>`; the structure is checked, the type is discovered by the module.
      if (parseTeamsChatRef(trimmed) !== null) return trimmed;
      if (trimmed.startsWith(TEAMS_REF_PREFIX))
        throw new WaError(
          "INVALID_INPUT",
          `"${ref.slice(0, 40)}" is not a valid Teams chat (use teams:<account>:<chatId>)`,
          {
            reason: "chat_not_resolved",
          },
        );
      const digits = trimmed.replace(/\D/g, "");
      if (/^\+?[\d\s()-]+$/.test(trimmed) && digits.length >= 10 && digits.length <= 15)
        return `${digits}@s.whatsapp.net`;
      const alias = (await deps.host.listAliases()).find(
        (a) => a.alias.toLowerCase() === trimmed.toLowerCase(),
      );
      if (alias) return alias.jid;
      throw new WaError(
        "NOT_FOUND",
        `"${ref}" is not an alias, a phone number or a JID (create an alias with wa alias set)`,
        {
          reason: "chat_not_resolved",
        },
      );
    },
  });

  return {
    service,
    engine: running,
    matchChat: (text) => matchWatchChat(text, service),
    pendingCard: () => service.pendingCard(),
    answerCard: (id, answer) => service.answerCard(id, answer),
    teamsSource: source,
    teamsReplies,
    start: async () => {
      await running.start();
      teamsReplies?.start();
      await source.start();
    },
    stop: () => {
      running.stop();
      teamsReplies?.stop();
      bindWatch(null);
      return source.stop();
    },
  };
}
