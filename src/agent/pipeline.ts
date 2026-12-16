/**
 * Assistant pipeline: `ingest(candidate) -> decide -> queue -> run -> reply`.
 * It is also the entry point of `wa agent simulate`. It only talks to ports: `ClaudeRunner`, `ReplySender`,
 * `AudioPipeline`, `MemoryInjector`, `ApprovalService`, `RunTokenIssuer`.
 *
 * Rules that live here:
 * - the `agent_inbox` row is created atomically (`begin` ignores a duplicate) and the cursor never moves back;
 * - a command and an approval reply come BEFORE the trigger and never start a run;
 * - a forwarded message is context (10 min), never a request;
 * - messages that arrive during a run become ONE turn after it;
 * - a run that never reached the model (`startup_timeout`, `tools_unavailable`) is repeated once, because nothing was
 *   done; a run that stopped midway (deadline, idleness, process ended, `claude` error) gets ONE new attempt in a fresh
 *   process and conversation, with the exact list of what already ran so nothing is repeated (instead of asking the
 *   owner to send `/retry`); `/cancel`, pause and shutdown never get a new attempt, and `/retry` stays available;
 *   a daemon restart in the middle of a run still waits for `/retry`;
 * - a reply with a tool call written as text never reaches the owner: the daemon continues the same session once
 *   asking for the real call and, if markup comes again, sends a fixed sentence;
 * - 3 failures in a row pause the assistant (circuit breaker); resuming requires the human gate.
 */
import { randomUUID } from "node:crypto";
import {
  CHANNEL_IDS,
  ChannelId,
  type ChatSendPendingRef,
  PANEL_TOOLS,
  PanelToolKind,
  type QuotedText,
} from "@wa-agent/contracts";
import { isAudioError } from "../audio/errors.js";
import type { AudioPipeline } from "../audio/pipeline.js";
import type {
  AgentStatus,
  ApprovalService,
  AssistantRuntimeDeps,
  ClaudeEvent,
  ClaudeRunner,
  ClaudeRunRequest,
  ClaudeRunResult,
  Clock,
  IgnoreReason,
  InboundCandidate,
  InboxRow,
  LanguageControl,
  MemoryInjector,
  ModelImage,
  ReplySender,
  RequestOrigin,
  RunRecord,
  RunTokenIssuer,
  RunTriggerKind,
  TextDelta,
  TriggerDecision,
} from "../core/agent-ports.js";
import type { DownloadMediaResult, MessageTarget } from "../core/api.js";
import type {
  ChannelAdapter,
  ChannelRegistry,
  ConversationId,
  OwnerRequestTurnRef,
  TurnEvent,
  TurnFailReason,
} from "../core/channel-ports.js";
import { clipWithMarker } from "../core/text.js";
import type { Message } from "../core/types.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import {
  type AssistantConfig,
  isAgentCliBackend,
  isGatewayBackend,
  isOpenAiHttpBackend,
} from "../policy/assistant-config-schema.js";
import { parseApprovalReply } from "./approvals/reply-grammar.js";
import {
  type AutoRetryState,
  autoRetryNote,
  failureNotice,
  isAutoRetryable,
  type ToolCallRecord,
  trackToolEvent,
} from "./auto-retry.js";
import { toEpochMs } from "./backends/queue.js";
import { CARD_REPLY_MAX_CHARS } from "./cards/interpreter.js";
import {
  buildQuotedTextBlocks,
  buildWebContextBlocks,
  CaptureAdapter,
  InMemoryChannelRegistry,
  isTaintedQuote,
  isTypedOwnerWebBatch,
  isVisibleTool,
  NoticeCode,
  outboundText,
  type SpokenPurpose,
  toolLabelOf,
  type WebContext,
  type WebTurnFile,
  type WebTurnInput,
  WhatsAppAdapter,
  webBatchHasDossiers,
} from "./channels/index.js";
import { type CommandActions, CommandRouter, type RetryOutcome } from "./commands.js";
import {
  buildSummaryBlock,
  buildSummaryPrompt,
  continuityApplies,
  finishSummary,
  type StoredSummary,
  summaryMaterial,
} from "./continuity/summary.js";
import { loadModelImage } from "./conversation/images.js";
import {
  buildPendingQuestionBlock,
  extractTrailingQuestion,
  PENDING_QUESTION_WINDOW_MS,
} from "./conversation/pending-question.js";
import { buildQuotedBlock } from "./conversation/quote.js";
import {
  buildQuoteChainBlock,
  type QuoteChain,
  type QuoteChainSources,
  type QuoteHop,
  walkQuoteChain,
} from "./conversation/quote-chain.js";
import type { ConversationService, QuoteContext } from "./conversation/service.js";
import { formatLocal } from "./daemon-state.js";
import { candidateFromMessage } from "./inbox/candidate.js";
import type { LateCards } from "./inbox/late-cards.js";
import {
  LATE_LOOKUP_ROWS,
  LATE_MAX_AGE_MS,
  LATE_MAX_MESSAGES,
  LATE_NOTICE_EXCERPT_CHARS,
  type LateRecoveryReport,
  type LateRecoveryRequest,
  type LateSkip,
  LateSkipReason,
} from "./inbox/late-types.js";
import type { ReplyRouter } from "./inbox/reply-router.js";
import type { DefaultTriggerPolicy } from "./inbox/trigger-policy.js";
import { runLangCommand } from "./lang-command.js";
import { backendSwitchNotice, type RunLimiter, usageLimitNotice, usageWaitNotice } from "./limits.js";
import { buildOtherChannelRequestsBlock } from "./other-channel-requests.js";
import { countPanelWriteCalls } from "./panel-duty.js";
import { buildTurnPrompt, type ForwardedContext, personaVersionFor, type TurnRequest } from "./prompt.js";
import { describeBackend } from "./providers/provider-description.js";
import { RunQueue } from "./queue.js";
import { isBlankReply } from "./reply/blank-reply.js";
import {
  containsToolCallMarkup,
  toolMarkupContinuation,
  toolMarkupFallback,
  toolMarkupFreshRetryNote,
} from "./reply/tool-markup.js";
import { ToolOutcome, toolSummaryFromDuration } from "./run-trace.js";
import type { RunnerRequest } from "./runner/claude-runner.js";
import { CCA_TOOL_PREFIX } from "./runner/launch-profile.js";
import { ConversationSessions } from "./session/conversation-sessions.js";
import type { AgentStoreEx } from "./store/agent-store.js";
import type { JudgeItem, TaintJudge } from "./taint-judge/judge.js";
import type { TranscriptFixer, TranscriptFixResult } from "./transcript-fix.js";
import {
  buildEarlierHistoryBlock,
  buildHistoryBlock,
  HISTORY_MAX_AGE_MS,
  type HistoryBlock,
  type TrustedEntry,
} from "./trusted-history.js";
import type { UsageWaitPort } from "./usage-wait.js";
import { OwnerVoiceTranscripts, TURN_FILL_DEADLINE_MS } from "./voice-transcripts.js";

/** Forwarded context is valid for 10 minutes. */
export const FORWARDED_CONTEXT_TTL_MS = 10 * 60 * 1000;
const MAX_FORWARDED_CONTEXT = 5;
/** Forwarded text is kept up to 20,000 characters (it can be clipped again later). */
const MAX_FORWARDED_CHARS = 20_000;
const REQUEST_CACHE_SIZE = 20;
const BOOT_NOTICE_RETRY_MS = 30_000;
const BOOT_NOTICE_MAX_TRIES = 20;
/** How many recent runs the per-session taint lookup inspects (the session rotates well before that). */
const SESSION_TAINT_LOOKBACK = 200;
/** Cap on tool calls without a result kept to measure duration. */
const TOOL_START_CAP = 500;
/** How many times a run that never reached the model is repeated (nothing was done, so it is safe). */
const STARTUP_RETRIES = 1;
const DEFAULT_STARTUP_RETRY_DELAY_MS = 5000;
/** Startup failures, before the model acts: no side effect is possible. */
const STARTUP_FAILURES: ReadonlySet<string> = new Set(["startup_timeout", "tools_unavailable"]);

/** Continuation result summed with the first attempt (costs and steps belong to both processes). */
function mergeRuns(first: ClaudeRunResult, second: ClaudeRunResult): ClaudeRunResult {
  const backendSwitch = second.backendSwitch ?? first.backendSwitch;
  return {
    ...second,
    // A conversation that restarted on another account in the first part is still a new one.
    ...(first.conversationRestarted || second.conversationRestarted ? { conversationRestarted: true } : {}),
    ...(backendSwitch ? { backendSwitch } : {}),
    numTurns: first.numTurns + second.numTurns,
    costUsdDelta: first.costUsdDelta + second.costUsdDelta,
    costUsdTotal: Math.max(first.costUsdTotal, second.costUsdTotal),
    permissionDenials: [...first.permissionDenials, ...second.permissionDenials],
  };
}

/**
 * The panel write and control tools (`wa_panel_*` that are not reads), taken from the contract so a new one is
 * covered without touching this file. Their answers hold only ids, numbers and states, never text stored in the panel
 * (spec S-16, tested for every one of them), so a run that calls them has not read third-party content. The panel
 * READ tools are not here: they return text that summarizes other people's messages and keep tainting the run.
 */
const PANEL_CLEAN_TOOLS = PANEL_TOOLS.filter((tool) => tool.kind !== PanelToolKind.Read).map(
  (tool) => tool.mcp,
);

/**
 * `wa_*` tools that do NOT read third-party content: every other tool taints the run. Also outside tainting: the
 * assistant's own tools that only return enumerations or act on the owner.
 * `wa_topics_*` are outside too (the assistant's own working memory); reading an `unverified` topic taints by ROUTE,
 * like `wa_memory_*`.
 * `wa_read_message` taints by ROUTE (the reader marks the run before returning any content that is not the owner's own
 * text or voice), not by name.
 * The panel write and control tools are outside too (`PANEL_CLEAN_TOOLS`), the panel reads are not.
 */
const UNTAINTED_WA_TOOL = new RegExp(
  `^(wa_agent_status|wa_memory_[a-z]+|wa_topics_[a-z]+|wa_totp_status|wa_diary_summary|wa_daemon_restart|wa_sessions_inbox_send|wa_sessions_inbox_move|wa_sessions_inbox_status|wa_read_message|wa_delete_owner_message|wa_chat_send_file|${PANEL_CLEAN_TOOLS.join("|")})$`,
);
/** Identity of a trusted-log entry for the judge's "cleared" set: when it was said and what. */
function clearedKey(e: { at: number; text: string }): string {
  return `${e.at}\u0000${e.text}`;
}
/** Web turns remembered with the run that answered them (a bounded memory, oldest first out). */
const WEB_TURN_MEMORY = 1000;
const WA_TOOL_PREFIX = "mcp__wa__";
const PERMISSION_TOOL_PREFIX = "mcp__wa-perm__";

/** What the pipeline needs from the host (a subset of `WaApi & AssistantHost`). */
export interface PipelineHost {
  selfJid(): string | null;
  getMessageContext?(input: MessageTarget & { before?: number; after?: number }): Promise<Message[]>;
  downloadMedia?(input: MessageTarget): Promise<DownloadMediaResult>;
  setTyping?(input: { chat: string; state: "composing" | "recording" | "paused" }): Promise<unknown>;
}

/** `buildLaunch` options for runs outside the main conversation. */
export interface LaunchOptions {
  /** `--no-session-persistence`: the run leaves no transcript (wake and revival). */
  ephemeral?: boolean;
  /** No `wa` MCP and no built-in tools (watch suggestion). */
  noTools?: boolean;
  /** Model and effort of this run (fast voice fix); absent = the assistant's own. */
  model?: string;
  effort?: string;
  /** The content judge: its rubric is the run's only instruction (no persona, no memory, no tools). */
  judgeRubric?: string;
  /** Group assistant profile (only WebSearch and WebFetch, no MCP, no permission tool). */
  group?: boolean;
  /** The group run gets the daemon's browser (unlocks only the `mcp__gbrowser__*` tools). */
  groupBrowser?: boolean;
  /** The group run gets the shopping-list tools (`mcp__gbrowser__list_*`). */
  groupList?: boolean;
  /** Text appended to the fixed instructions of this run (the channel's own instructions, for a web turn). */
  extraInstructions?: string;
}

export interface LaunchParts {
  profile: ClaudeRunRequest["profile"];
  mcpConfig: ClaudeRunRequest["mcpConfig"];
  /** `wa-perm` of this run (with the run token in the environment). */
  permissionServer?: ClaudeRunRequest["permissionServer"];
}

export interface PipelineDeps {
  config: () => AssistantConfig;
  store: AgentStoreEx;
  host: PipelineHost;
  policy: DefaultTriggerPolicy;
  runner: ClaudeRunner;
  reply: ReplySender;
  runTokens: RunTokenIssuer;
  limiter: RunLimiter;
  /**
   * Where the owner's requests wait while every account is at its usage limit. Absent: the request is refused with
   * the limit notice and nothing resumes it.
   */
  usageWait?: UsageWaitPort;
  /** Asks the account manager for fresh usage before the limiter decides (cached, never throws). */
  refreshAdvice?(): Promise<void>;
  clock: Clock;
  logger: AssistantRuntimeDeps["logger"];
  /** Working directory of `claude` (already created by the runtime). */
  workspaceDir: string;
  /**
   * The instructions only one channel's conversation has (the panel chat's pack): their text and hash. The text is
   * appended to the fixed instructions of that conversation's turns and a different hash starts a new session.
   * `null`: the conversation has none (WhatsApp).
   */
  conversationInstructions?(conversationId: ConversationId): { text: string; hash: string } | null;
  /** Builds the profile and `--mcp-config` of ONE run (the token goes in the MCP child's environment). */
  buildLaunch(runId: string, token: string, options?: LaunchOptions): LaunchParts;
  commands?: CommandRouter;
  /** Card for late messages in `ask` mode (absent = only lists them and points to `wa agent catch-up`). */
  lateCards?: Pick<LateCards, "open">;
  /** `/usage`: reads the Claude Code account usage without running the assistant. */
  usageProbe?: () => Promise<string>;
  /** `/lang`: reads and persists the communication language. */
  language?: LanguageControl;
  audio?: Pick<AudioPipeline, "transcribeMessage" | "transcribeFile">;
  /**
   * Voice transcript correction before the echo (a tool-less run with only the owner's data). Never throws; at worst
   * it returns the raw text. Absent = the raw transcript stands.
   */
  transcriptFixer?: Pick<TranscriptFixer, "correct">;
  memoryInjector?: MemoryInjector;
  approvals?: Pick<ApprovalService, "matchReply" | "cancelRun" | "listPending">;
  /**
   * Router for the owner's replies (quote, bare reply, reply to a session question). Runs after the loop
   * guard and before the command planner; `handled` ends the item without waking the assistant.
   */
  replyRouter?: Pick<ReplyRouter, "routeSync">;
  /**
   * Owner intents recognized by the daemon, without a model (granting or revoking a bypass). `match` is synchronous and
   * returns the action to run, or `null` to continue to the assistant; the action returns the reply text (or
   * `null` when the service already spoke to the owner).
   */
  ownerIntents?: {
    /**
     * `owner` (id and instant of the owner's message) lets the group card check ordering: a bare digit only decides the
     * card that is the daemon's latest output and came before the message.
     */
    match(
      text: string,
      owner?: { messageId: string; timestamp: number },
    ): (() => Promise<string | null>) | null;
    /**
     * "send to session X: ..." (or choosing the number of such a request): the daemon delivers the owner's literal
     * message to the session inbox, without a model. It also works with a quote (the quote can give the target).
     */
    matchRelay?(input: {
      text: string;
      messageId: string;
      quotedMessageId: string | null;
      /**
       * The assistant cannot run (limit); the loose form ("... Send to session X") also works,
       * and the daemon carries the owner's whole message.
       */
      loose?: boolean;
    }): (() => Promise<string | null>) | null;
    /** Is an authenticator code request waiting? Voice and images do not pass in this interval. */
    codeRequestPending?(): boolean;
    /**
     * Is the message only a security code (4 to 10 digits, with or without separators, and a short code)? If it got
     * here, no secrets screen claimed it (there is no open request): it goes neither to the model nor to a session.
     */
    isLoneCode?(text: string): boolean;
  };
  /**
   * Daemon cards waiting for a reply (approval, watch, held message, broad grant). The owner's free-words reply
   * ("yes", "go ahead", "never mind", "the first one") is read by an interpreter (a tool-less model) that only returns
   * which card and which option; the daemon validates that the card is open, belongs to the owner and has not
   * expired, and applies it. Digit, code and reaction stay structural, before this.
   */
  /**
   * The independent judge of third-party content (docs/SECURITY-MODEL.md). Absent or off = every mark stays as it
   * always was. On, a mark that comes only from text the judge can read (forwarded text, the pending question, an
   * untrusted link of the quote chain, an old answer marked in the history) is released when the judge calls THAT text
   * safe; unsafe, a late, failed or invalid verdict, or anything it cannot read (an image, an unreadable link) keeps it.
   */
  taintJudge?: Pick<TaintJudge, "assess" | "allSafe" | "enabled">;
  ownerCards?: {
    /** Is a card open? Synchronous. */
    hasOpen(): boolean;
    /**
     * Is a group-send card requested by this run waiting for the owner? While there is one, the run's idle clock does
     * not kill it (the send is parked on the owner's reply, as in an approval).
     */
    pendingForRun?(runId: string): boolean;
    /** The digit 1 or 2 quoting a group-send card message (structural, no model). */
    matchQuoted?(text: string, quotedMessageId: string): (() => Promise<string | null>) | null;
    /** Interprets and applies. `handled: false` = it was not a card reply: the message follows the common path. */
    answer(input: {
      text: string;
      messageId: string;
      timestamp: number;
      quotedMessageId: string | null;
    }): Promise<{ handled: boolean; reply: string | null }>;
  };
  /**
   * Sweep of approval requests that were `pending` when the daemon went down. Runs BEFORE `store.sweepBoot`
   * (which does not touch approvals) and never blocks startup: a failure becomes a log.
   */
  bootApprovalSweep?: () => Promise<unknown>;
  /** `<open_session_questions>` block for the owner's next request; `null` without an open question. */
  openQuestionsBlock?: () => string | null;
  /**
   * `<daemon_state>` block of every turn: grants, open code request, inbox, session mode and the daemon's latest
   * actions, all assembled by the daemon. `null` when there is nothing to say.
   */
  daemonStateBlock?: () => string | null | Promise<string | null>;
  /**
   * `<owner_messages>` block: the owner's recent utterances with the id of each, assembled by the daemon from its own
   * database, so the model can forward an earlier message by id (`ownerMessageIds`).
   */
  ownerMessagesBlock?: (input: { now: number; currentIds: readonly string[] }) => string | null;
  /**
   * `<conversation_topics>` block: the assistant's working memory by topic, assembled by the daemon on every turn
   * (with `--resume` or after a rotation). `null` = no block; a failure to build it becomes a warning and the turn goes on.
   */
  topicsBlock?: (input: { now: number }) => { text: string; includesUnverified: boolean } | null;
  /**
   * `<subjects_panel>` block: the owner's subjects panel (optional add-on), fetched by the daemon on every turn. It
   * never throws and answers `null` (no block) when the panel is absent or slow. Read-only and labelled, so it does
   * not mark the turn as having seen unverified context (every item in the real panel is written by the classifier).
   */
  panelBlock?: (input: { now: number }) => Promise<{ text: string } | null>;
  /** Wait before repeating a run that never reached the model (default 5 s; 0 in tests). */
  startupRetryDelayMs?: number;
  /**
   * Conversation thread: `<conversation_state>` block of every turn, quote as a target, turn context for the target
   * check and the action ledger. Absent = none of that (simple tests).
   */
  conversation?: ConversationService;
  /** `/cancel`: also cancels what the pipeline cannot see (async delegations, open code request). */
  onCancel?: () => void;
  /** Problem diary: only kind and tool, never text. */
  diary?: { record(event: { kind: "launch_error"; at: number }): void };
  /** Human gate for `resume`: throws if not approved. Absent = no gate (tests). */
  resumeGuard?: (source: "chat" | "cli") => Promise<void>;
  /** Does `<state>/PAUSE` exist? (layer 3 of the stop button). */
  pauseFileExists?: () => boolean;
  /** Typing indicator (best effort). */
  setTyping?: (state: "composing" | "paused") => Promise<unknown>;
  /**
   * The channels the owner can be answered on. The pipeline registers the WhatsApp adapter itself (from `reply`,
   * `setTyping` and `host`); whoever turns another channel on registers its adapter here.
   */
  channels?: ChannelRegistry;
  /**
   * Run lifecycle observer: the daemon wires this to the registry that `ApprovalService`
   * consults (active run, `tool_use` seen in the stream). Observer errors are isolated.
   */
  runObserver?: {
    begin(runId: string): void;
    event(runId: string, event: ClaudeEvent): void;
    end(runId: string): void;
  };
}

export interface DetachedRunRequest {
  prompt: string;
  kind:
    | "notify_wake"
    | "revival"
    | "watch_fire"
    | "card_reply"
    | "transcript_fix"
    | "group_reply"
    | "context_summary"
    | "taint_judge";
  /** Tainted from the first token (wake). Revival is not tainted. */
  tainted: boolean;
  /** Already known run id (revival: the pre-authorization is tied to it). */
  runId?: string;
  /**
   * Watch: the final text goes back to the caller in `text` (status `completed`) instead of going to the owner; the
   * caller verifies and delivers it.
   */
  returnText?: boolean;
  /** No tools at all (neither the `wa` MCP nor the built-in ones): the model only reads the prompt. */
  noTools?: boolean;
  /** The run does not show the "typing" presence (the summarizing turn of a rotation is not an answer). */
  quiet?: boolean;
  /** Own model and effort of this run (voice fix); absent = the assistant's own. */
  model?: string;
  effort?: string;
  /** The judge's rubric: it replaces the assistant's persona as the ONLY instruction of the run (implies `noTools`). */
  judgeRubric?: string;
  /** Runs with the group assistant profile (implies no `wa` MCP and no owner tools). */
  group?: boolean;
  /** Sees the run events (the group assistant checks whether a web search happened). */
  onEvent?: (event: ClaudeEvent) => void;
  /** Group browser of this run (the daemon's HTTP MCP server). Only with `group`. */
  groupBrowser?: { url: string; token: string };
  /** The server above also serves the group's shopping-list tools. */
  groupList?: boolean;
  /** `false` = the server above serves only the list (no browser tools); absent = with them. */
  groupBrowserTools?: boolean;
}

export interface DetachedRunOutcome {
  status: "replied" | "completed" | "failed" | "limit" | "paused";
  messageId: string | null;
  /** Only with `returnText`. */
  text?: string;
  /** What is known about the model run (account that answered, turns, cost, failure), for the group trace. */
  run?: {
    account: string | null;
    numTurns: number;
    costUsd: number;
    failure: string | null;
    sessionId: string;
  };
}

export interface DetachedRunHandle {
  runId: string;
  outcome: Promise<DetachedRunOutcome>;
  cancel(): void;
}

export interface IngestOptions {
  /** Local audio (only from `simulate`): skips the download. */
  audioPath?: string;
  /** Replies go to this array instead of the chat (only from `simulate`). */
  capture?: string[];
  /** Set by `ingest` from the candidate: the conversation whose channel the replies of this request go to. */
  conversationId?: ConversationId;
  /** A request typed in the panel chat: the id of its turn, the quote and the context the screen sent. */
  web?: WebTurnInput;
}

/**
 * Where an output of the pipeline goes: the channel of a conversation, or the array of a captured `simulate`.
 * `noticeCode` names a notice the channel may word on its own (the default is the generic daemon notice).
 */
/** The history of a restarted conversation: the `<recent_history>` text and, next to a summary, the earlier messages. */
type RestartHistory = HistoryBlock & { earlierText: string | null };

type OutputTarget = Pick<IngestOptions, "capture" | "conversationId"> & {
  noticeCode?: string;
  /** The owner message a WhatsApp reply quotes (the reply bubble), when the conversation moved on during the turn. */
  quoteMessageId?: string;
};

/** Internal options for preparing a late message (the item goes back to the caller instead of entering the queue). */
interface PrepareOptions extends IngestOptions {
  collect?: (item: WorkItem) => void;
}

export interface IngestResult {
  decision: TriggerDecision;
  /** Resolves when the item finished (run completed, command handled or discarded). */
  done: Promise<void>;
}

interface WorkItem {
  candidate: InboundCandidate;
  /** The conversation the request belongs to; a turn never mixes items of two conversations. */
  conversationId: ConversationId;
  origin: RequestOrigin;
  /** Request text (the transcript, for voice; the corrected one when the correction applied). */
  text: string;
  /** What Whisper returned, when the correction changed the text. */
  rawTranscript?: string;
  attachmentPath: string | null;
  /** `mimetype` of the downloaded image (the real type is checked from the first bytes). */
  imageMime?: string | null;
  /** `simulate` in capture mode: where this request's replies go, instead of a chat. */
  capture?: string[];
  /** A request of the panel chat: the id its turn events carry, the quote and the screen context. */
  web?: WebTurnInput;
  /** Owner message that arrived late and had not been processed yet (recovery turn). */
  late?: boolean;
  /** The recovery turn only lists and asks (the card's "choose" option). */
  lateChoose?: boolean;
  settle: () => void;
}

/**
 * The turn events of one run of the panel chat. A batch can merge several requests: the content events (text, tools,
 * approvals) carry the id of the first one and every request gets its own end, so none stays queued on the screen.
 */
interface TurnTrack {
  conversationId: ConversationId;
  primary: string;
  all: string[];
  startedAt: number;
  /** Characters of text streamed so far: where the next delta starts. */
  offset: number;
  /** When each visible tool call started, and which tool it is. */
  toolStarts: Map<string, { at: number; name: string }>;
}

interface CachedRequest {
  candidate: InboundCandidate;
  options: IngestOptions;
}

/** Reasons that leave no inbox row: they are not owner messages (or already have a row). */
const NO_ROW_REASONS: ReadonlySet<IgnoreReason> = new Set([
  "not_from_me",
  "not_self_chat",
  "own_reply",
  "duplicate",
]);

export function formatAge(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return t("agentRuntime.pipeline.ageMinutes", { count: minutes });
  return t("agentRuntime.pipeline.ageHours", { count: Math.round(minutes / 60) });
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Fixed reply to a lone code with no open request (daemon text, never model output). */
export function loneCodeNotice(): string {
  return t("agentRuntime.pipeline.loneCodeNotice");
}

/** The message is only a card option digit (closed format, the same as the daemon cards). */
const LATE_OPTION_DIGIT = /^[1-9]\s*[.!]?$/;

/** Why each late message was not run, in words for the owner (the reason keeps its enum value in code). */
function lateSkipText(reason: LateSkipReason): string {
  switch (reason) {
    case LateSkipReason.LoneCode:
      return t("agentRuntime.pipeline.lateSkip.loneCode");
    case LateSkipReason.Command:
      return t("agentRuntime.pipeline.lateSkip.command");
    case LateSkipReason.CardReply:
      return t("agentRuntime.pipeline.lateSkip.cardReply");
    case LateSkipReason.NotOwnerRequest:
      return t("agentRuntime.pipeline.lateSkip.notOwnerRequest");
    case LateSkipReason.TooOld:
      return t("agentRuntime.pipeline.lateSkip.tooOld");
    case LateSkipReason.OverLimit:
      return t("agentRuntime.pipeline.lateSkip.overLimit", { limit: LATE_MAX_MESSAGES });
    case LateSkipReason.Unsupported:
      return t("agentRuntime.pipeline.lateSkip.unsupported");
  }
}

/** Reasons where showing the excerpt helps the owner and exposes nothing (never a lone code, command or card reply). */
const LATE_EXCERPT_REASONS: ReadonlySet<LateSkipReason> = new Set([
  LateSkipReason.TooOld,
  LateSkipReason.OverLimit,
  LateSkipReason.Unsupported,
]);

function lateKindLabel(c: InboundCandidate): string {
  if (c.kind === "voice" || c.kind === "audio") return t("agentRuntime.pipeline.lateKind.voiceNote");
  if (c.kind === "image") return t("agentRuntime.pipeline.lateKind.image");
  return t("agentRuntime.pipeline.lateKind.message");
}

/** Line for a late message with the local time (and the excerpt, when it is safe to show). */
export function lateLine(c: InboundCandidate, now: number, withExcerpt: boolean): string {
  const text = c.text?.trim() ?? "";
  const excerpt =
    withExcerpt && text !== ""
      ? t("agentRuntime.pipeline.lateExcerpt", { text: oneLine(text, LATE_NOTICE_EXCERPT_CHARS) })
      : "";
  return `${formatLocal(c.timestamp, now)}, ${lateKindLabel(c)}${excerpt}`;
}

/** What was NOT run and why. */
export function lateSkippedNotice(skipped: readonly LateSkip[], now: number): string {
  const lines = skipped.map((entry) =>
    t("agentRuntime.pipeline.lateSkippedItem", {
      line: lateLine(entry.candidate, now, LATE_EXCERPT_REASONS.has(entry.reason)),
      reason: lateSkipText(entry.reason),
    }),
  );
  return [t("agentRuntime.pipeline.lateSkippedHeader"), ...lines].join("\n");
}

export class AgentPipeline {
  private readonly queue: RunQueue<WorkItem>;
  private readonly forwarded: (ForwardedContext & { messageId: string })[] = [];
  private readonly requestCache = new Map<string, CachedRequest>();
  private readonly preparing = new Set<AbortController>();
  private readonly detached = new Set<Promise<unknown>>();
  private readonly taintedRuns = new Set<string>();
  /** The `seq` of the newest WhatsApp message the owner sent that the pipeline claimed: a turn older than it moved on. */
  private latestOwnerSeq = 0;
  private readonly pendingReplies = new Map<
    string,
    { text: string; askedAt: number; fromTaintedTurn: boolean }
  >();
  /**
   * Runs whose prompt showed an `unverified` note or topic (text that may have come from third parties, labeled as
   * data). It does not taint the run (the other capabilities stay the same), but the run does not record a directive.
   */
  private readonly unverifiedContextRuns = new Set<string>();
  /** Claude conversations that already carried `unverified` context (`--resume` loads that text). */
  private readonly unverifiedContextSessions = new Set<string>();
  private readonly commands: CommandRouter;
  private readonly detachedControllers = new Set<AbortController>();
  private currentRunId: string | null = null;
  private stopping = false;
  private bootNotices: { text: string; purpose: SpokenPurpose; runId: string | null }[] = [];
  private flushingNotices = false;
  private cancelBootRetry: (() => void) | null = null;
  /** Images without a caption waiting for the owner's next message. */
  private held: WorkItem[] = [];
  private cancelHeldTimer: (() => void) | null = null;
  /**
   * Tools each in-flight run already called, with the outcome seen in the stream (a new attempt in a fresh process
   * does not repeat them).
   */
  private readonly toolsCalled = new Map<string, ToolCallRecord[]>();
  /** `tool_use` still without a result (start of each call, for the trace duration). */
  private readonly toolStarts = new Map<string, { runId: string; name: string; at: number }>();

  /** The turn events of the runs of the panel chat that are in progress, by run id. */
  private readonly turns = new Map<string, TurnTrack>();
  /** The run that answered each web turn, so a later quote can ask whether that turn read third-party text. */
  private readonly runOfWebTurn = new Map<string, string>();
  /** The requests of the daemon the owner attached to the turn of each run in progress (by run id), set from the request itself. */
  private readonly ownerRequestsOfRun = new Map<string, readonly string[]>();

  /** The channels the owner is answered on, and the WhatsApp one the pipeline builds from its own dependencies. */
  private readonly channels: ChannelRegistry;
  private readonly whatsapp: WhatsAppAdapter;
  /** The Claude session of each conversation. */
  private readonly sessions: ConversationSessions;

  /**
   * The only path that transcribes, corrects and stores the owner's voice (turn, recovery and tools). The
   * daemon calls `voice.ensure` in the tools and `voice.start` at startup.
   */
  readonly voice: OwnerVoiceTranscripts;

  constructor(private readonly deps: PipelineDeps) {
    this.commands = deps.commands ?? new CommandRouter();
    this.voice = new OwnerVoiceTranscripts({
      ...(deps.audio ? { audio: deps.audio } : {}),
      ...(deps.transcriptFixer ? { fixer: deps.transcriptFixer } : {}),
      store: deps.store,
      message: async (chatJid, id) => {
        const read = deps.host.getMessageContext;
        if (!read || id.startsWith("sim:")) return null;
        const found = await read({ chat: chatJid, messageId: id, before: 0, after: 0 });
        return found.find((m) => m.id === id) ?? null;
      },
      selfJid: () => deps.host.selfJid(),
      clock: deps.clock,
      logger: deps.logger,
      codeRequestPending: () => this.codeRequestPending(),
      isPaused: () => this.isPaused(),
    });
    this.channels = deps.channels ?? new InMemoryChannelRegistry();
    this.whatsapp = new WhatsAppAdapter({
      reply: deps.reply,
      clock: deps.clock,
      ...(deps.setTyping ? { setTyping: deps.setTyping } : {}),
      typingEnabled: () => deps.config().reply.typingIndicator,
      host: deps.host,
      isAssistantOutput: (chat, id) => deps.store.ledger.has(chat, id),
    });
    this.channels.register(this.whatsapp);
    this.sessions = new ConversationSessions({
      conversations: deps.store.conversations,
      clock: deps.clock,
      config: () => deps.config().session,
      personaVersion: () => personaVersionFor(),
      instructionsHash: (id) => deps.conversationInstructions?.(id)?.hash ?? null,
      contextTrigger: (id) => continuityApplies(id, deps.config().continuity),
      lastActivityOverride: (id) =>
        id === ChannelId.WhatsApp ? (deps.store.runs.list(1)[0]?.endedAt ?? null) : undefined,
      isTainted: (sessionId) => this.isSessionTainted(sessionId),
      onTaintedRotation: () =>
        deps.logger.info({ event: "main_conversation_rotated" }, "tainted main conversation rotated"),
    });
    const trigger = deps.config().trigger;
    this.queue = new RunQueue<WorkItem>({
      clock: deps.clock,
      coalesceWindowMs: trigger.coalesceWindowMs,
      maxQueue: () => deps.config().trigger.maxQueue,
      // One turn at a time across channels, but a turn never mixes two conversations.
      groupOf: (item) => item.conversationId,
      execute: (batch, signal) => this.executeBatch(batch, signal),
      onError: (error, batch) => {
        this.deps.logger.error({ err: errorMessage(error) }, "assistant run crashed");
        this.failTurns(batch, "error");
        for (const item of batch) item.settle();
      },
    });
  }

  // ---- entry --------------------------------------------------------------------------------

  /**
   * Admits a candidate. The synchronous part (guard, inbox row, cursor, decision) happens before the first
   * `await`, so calls in sequence preserve order. Long work (command with a dialog, transcription, run) goes on in
   * the background; `done` resolves when it ends.
   */
  ingest(candidate: InboundCandidate, options: IngestOptions = {}): IngestResult {
    const now = this.deps.clock.now();
    options = { ...options, conversationId: candidate.conversationId };
    const blocked = this.deps.policy.guard(candidate, now);
    if (blocked) return this.rejectedByGuard(candidate, blocked, now);

    // Atomic claim: INSERT OR IGNORE. Failing here is a last-minute redelivery.
    const claimed = this.deps.store.inbox.begin(this.rowFor(candidate, now, "queued", null));
    if (!claimed) return this.ignored("duplicate");
    this.deps.store.inbox.setCursor(candidate.seq);
    if (candidate.conversationId === ChannelId.WhatsApp) {
      this.latestOwnerSeq = Math.max(this.latestOwnerSeq, candidate.seq);
    }

    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });

    // A lone security code with no open request never goes to the model, a session or the reply router.
    if (this.isLoneOwnerCode(candidate)) {
      this.detach(
        this.say(loneCodeNotice(), "notice", null, options)
          .catch((error) => this.deps.logger.error({ err: errorMessage(error) }, "lone code notice failed"))
          .finally(() => {
            // Its own reason, so the row does not come back in the next turn's `<owner_messages>` block.
            this.finishRow(candidate, "done", "lone_code");
            release();
          }),
      );
      return { decision: { trigger: false, reason: "command_handled" }, done };
    }

    // The owner's reply to a request or question (quote/bare): synchronous decision, before commands.
    const routed = this.deps.replyRouter?.routeSync(candidate, { tainted: this.taintedInbound(candidate) });
    if (routed?.handled) {
      const text = routed.reply;
      this.detach(
        Promise.resolve(text)
          .then((reply) => (reply === null ? undefined : this.say(reply, "notice", null, options)))
          .catch((error) =>
            this.deps.logger.error({ err: errorMessage(error) }, "assistant reply route failed"),
          )
          .finally(() => {
            this.finishRow(candidate, "done", "command_handled");
            release();
          }),
      );
      return { decision: { trigger: false, reason: "command_handled" }, done };
    }

    // The owner's literal request to carry their words to a session: the daemon delivers it, without a model.
    if (candidate.kind === "text" && candidate.text !== null && !candidate.forwarded) {
      const relay = this.deps.ownerIntents?.matchRelay?.({
        text: candidate.text,
        messageId: candidate.messageId,
        quotedMessageId: candidate.quotedMessageId,
      });
      if (relay) {
        this.recordTrusted("owner", candidate.text, null, candidate.conversationId);
        this.detach(
          relay()
            .then((reply) => {
              if (reply === null) return undefined;
              this.recordTrusted("daemon", reply, null, candidate.conversationId);
              return this.say(reply, "notice", null, options);
            })
            .catch((error) =>
              this.deps.logger.error({ err: errorMessage(error) }, "assistant owner relay failed"),
            )
            .finally(() => {
              this.finishRow(candidate, "done", "command_handled");
              release();
            }),
        );
        return { decision: { trigger: false, reason: "command_handled" }, done };
      }
    }

    // The owner's literal intent (granting or revoking a bypass): resolved by the daemon, the model takes no part.
    // Quotes and forwarded messages are left out: the phrase must be the owner's, new, in their own chat (the guard
    // already blocked the rest). The exception is a digit quoting a group-send card (structural: the quoted message is the card's).
    if (candidate.kind === "text" && candidate.text !== null && !candidate.forwarded) {
      const action =
        candidate.quotedMessageId === null
          ? this.deps.ownerIntents?.match(candidate.text, {
              messageId: candidate.messageId,
              timestamp: candidate.timestamp,
            })
          : this.deps.ownerCards?.matchQuoted?.(candidate.text, candidate.quotedMessageId);
      if (action) {
        this.recordTrusted("owner", candidate.text, null, candidate.conversationId);
        this.detach(
          action()
            .then((reply) => {
              if (reply === null) return undefined;
              this.recordTrusted("daemon", reply, null, candidate.conversationId);
              return this.say(reply, "notice", null, options);
            })
            .catch((error) =>
              this.deps.logger.error({ err: errorMessage(error) }, "assistant owner intent failed"),
            )
            .finally(() => {
              this.finishRow(candidate, "done", "command_handled");
              release();
            }),
        );
        return { decision: { trigger: false, reason: "command_handled" }, done };
      }
    }

    // A free-words reply to a daemon card. The interpreter runs outside the queue (a pending approval holds the queue
    // until answered); if it was not a reply, the message follows the common path.
    if (this.wantsCardInterpreter(candidate)) {
      const cards = this.deps.ownerCards as NonNullable<PipelineDeps["ownerCards"]>;
      this.detach(
        cards
          .answer({
            text: candidate.text as string,
            messageId: candidate.messageId,
            timestamp: candidate.timestamp,
            quotedMessageId: candidate.quotedMessageId,
          })
          .catch((error) => {
            this.deps.logger.warn({ err: errorMessage(error) }, "card interpreter failed");
            return { handled: false, reply: null };
          })
          .then(async (out) => {
            if (out.handled) {
              this.recordTrusted("owner", candidate.text as string, null, candidate.conversationId);
              if (out.reply !== null) {
                this.recordTrusted("daemon", out.reply, null, candidate.conversationId);
                await this.say(out.reply, "notice", null, options);
              }
              this.finishRow(candidate, "done", "command_handled");
              release();
              return;
            }
            this.continueAfterCards(candidate, options, release);
          }),
      );
      return { decision: { trigger: false, reason: "command_handled" }, done };
    }
    return this.continueAfterCards(candidate, options, release, done);
  }

  private isLoneOwnerCode(c: InboundCandidate): boolean {
    if (c.kind !== "text" || c.text === null || c.forwarded || c.quotedMessageId !== null) return false;
    try {
      return this.deps.ownerIntents?.isLoneCode?.(c.text) === true;
    } catch {
      return false;
    }
  }

  /** Free text from the owner with a card open: goes to the interpreter (never a slash command or a typed code). */
  private wantsCardInterpreter(c: InboundCandidate): boolean {
    if (c.kind !== "text" || c.text === null || c.forwarded || !this.deps.ownerCards) return false;
    const text = c.text.trim();
    if (text === "" || text.length > CARD_REPLY_MAX_CHARS || text.startsWith("/")) return false;
    if (parseApprovalReply(text) !== null) return false;
    try {
      return this.deps.ownerCards.hasOpen();
    } catch {
      return false;
    }
  }

  private continueAfterCards(
    candidate: InboundCandidate,
    options: IngestOptions,
    release: () => void,
    done?: Promise<void>,
  ): IngestResult {
    const finished = done ?? Promise.resolve();
    // Commands and approval replies come before the trigger and also apply while the assistant is paused.
    const plan = this.commands.plan(candidate, this.deps.approvals);
    if (plan) {
      this.detach(
        this.commands
          .execute(plan, {
            reply: (text) => this.say(text, "notice", null, options).then(() => undefined),
            actions: this.commandActions(candidate),
          })
          .catch((error) => this.deps.logger.error({ err: errorMessage(error) }, "assistant command failed"))
          .finally(() => {
            this.finishRow(candidate, "done", "command_handled");
            release();
          }),
      );
      return { decision: { trigger: false, reason: "command_handled" }, done: finished };
    }
    return { decision: this.afterCommands(candidate, options, release), done: finished };
  }

  /** A message from the owner in their own chat is not a third party; forwarded ones were already blocked by the guard. */
  private taintedInbound(_candidate: InboundCandidate): boolean {
    return false;
  }

  private hasPendingApproval(runId: string): boolean {
    if (this.deps.approvals?.listPending().some((record) => record.runId === runId)) return true;
    try {
      return this.deps.ownerCards?.pendingForRun?.(runId) === true;
    } catch {
      return false;
    }
  }

  /**
   * The assistant's last reply (full text) when it ended with a question the owner had not answered when this run began,
   * from the daemon's own record. The relay to a session attaches it so a short answer carries what it answers. Bounded
   * to the most recent runs.
   */
  runPendingReply(runId: string): { text: string; askedAt: number; fromTaintedTurn: boolean } | null {
    return this.pendingReplies.get(runId) ?? null;
  }

  private rememberPendingReply(
    runId: string,
    pending: { replyText: string; askedAt: number; fromTaintedTurn: boolean } | null,
  ): void {
    if (!pending) return;
    this.pendingReplies.set(runId, {
      text: pending.replyText,
      askedAt: pending.askedAt,
      fromTaintedTurn: pending.fromTaintedTurn,
    });
    while (this.pendingReplies.size > 20) {
      const oldest = this.pendingReplies.keys().next().value;
      if (oldest === undefined) break;
      this.pendingReplies.delete(oldest);
    }
  }

  /** Server truth about a run, for granting a bypass from the phone. `null` = unknown. */
  runContext(runId: string): { tainted: boolean; trigger: RunTriggerKind } | null {
    const row = this.deps.store.runs.get(runId);
    if (row?.status !== "running") return null;
    return { tainted: this.taintedRuns.has(runId) || row.tainted, trigger: row.triggerKind };
  }

  /**
   * Run outside the queue and the main conversation: a new ephemeral session, without `--resume`.
   * Serves the session-notice wake (tainted) and the revival of a late request (given run id, not
   * tainted). Respects pause and the limiter; the final text goes to the owner through the normal reply path.
   */
  startDetached(request: DetachedRunRequest): DetachedRunHandle {
    const controller = new AbortController();
    const runId = request.runId ?? `run_${randomUUID()}`;
    if (request.tainted) this.taintedRuns.add(runId);
    this.detachedControllers.add(controller);
    const outcome = this.runDetached(runId, request, controller.signal).finally(() => {
      this.detachedControllers.delete(controller);
    });
    return { runId, outcome, cancel: () => controller.abort() };
  }

  private async runDetached(
    runId: string,
    request: DetachedRunRequest,
    signal: AbortSignal,
  ): Promise<DetachedRunOutcome> {
    if (this.stopping || this.isPaused()) return { status: "paused", messageId: null };
    const noTools = request.noTools === true || request.judgeRubric !== undefined;
    const taskClass = noTools || request.group ? "aux-no-tools" : "assistant-turn";
    if (!this.deps.limiter.check(taskClass).ok) return { status: "limit", messageId: null };
    const config = this.deps.config();
    const now = this.deps.clock.now();
    const sessionId = randomUUID();
    const token = this.deps.runTokens.issue(runId);
    const record: RunRecord = {
      runId,
      triggerKind: request.kind,
      inboxIds: [],
      startedAt: now,
      endedAt: null,
      status: "running",
      claudeSessionId: sessionId,
      model: request.model ?? config.runner.model,
      numTurns: null,
      costUsd: null,
      failure: null,
      tainted: false,
      delegatedSessionId: null,
    };
    this.deps.store.runs.insert(record);
    const hash = this.deps.runTokens.hashOf(runId);
    if (hash) this.deps.store.runs.setTokenHash(runId, hash);
    this.observe(() => this.deps.runObserver?.begin(runId));
    if (request.quiet !== true) this.whatsapp.setActivity("working");
    const turn: { account: string | null; ranTools: boolean } = { account: null, ranTools: false };
    let result: ClaudeRunResult;
    try {
      const launch = this.deps.buildLaunch(runId, token, {
        ephemeral: true,
        ...(noTools ? { noTools: true } : {}),
        ...(request.group ? { group: true } : {}),
        ...(request.group && request.groupBrowser && request.groupBrowserTools !== false
          ? { groupBrowser: true }
          : {}),
        ...(request.group && request.groupList ? { groupList: true } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
        ...(request.judgeRubric ? { judgeRubric: request.judgeRubric } : {}),
      });
      const run: RunnerRequest = {
        runId,
        prompt: request.prompt,
        sessionId,
        resume: false,
        cwd: this.deps.workspaceDir,
        profile: launch.profile,
        mcpConfig: launch.mcpConfig,
        ...(request.group && request.groupBrowser ? { groupBrowser: request.groupBrowser } : {}),
        ...(launch.permissionServer ? { permissionServer: launch.permissionServer } : {}),
        signal,
        limits: {
          wallClockMs: config.runner.wallClockSec * 1000,
          idleMs: config.runner.idleSec * 1000,
          maxTurns: config.runner.maxTurns,
          maxBudgetUsd: config.runner.maxBudgetUsdPerRun,
        },
        onEvent: (event) => {
          this.onEvent(runId, event);
          try {
            request.onEvent?.(event);
          } catch {
            // A faulty observer never brings the run down.
          }
        },
        previousCostUsdTotal: 0,
        approvalPending: () => this.hasPendingApproval(runId),
        taskClass,
        turn,
      };
      result = await this.runWithRecovery(run, signal);
    } catch (error) {
      this.deps.logger.error({ err: errorMessage(error) }, "detached runner threw");
      result = {
        ok: false,
        text: "",
        sessionId,
        numTurns: 0,
        costUsdDelta: 0,
        costUsdTotal: 0,
        permissionDenials: [],
        failure: "spawn_error",
      };
      this.recordLaunchError();
    } finally {
      this.deps.runTokens.revoke(runId);
      this.observe(() => this.deps.runObserver?.end(runId));
      if (request.quiet !== true) this.whatsapp.setActivity("idle");
    }
    this.deps.approvals?.cancelRun(runId, "run ended");
    const cancelled = signal.aborted && !result.ok;
    this.deps.store.runs.update(runId, {
      endedAt: this.deps.clock.now(),
      status: result.ok ? "ok" : cancelled ? "cancelled" : "error",
      claudeSessionId: result.sessionId,
      numTurns: result.numTurns,
      costUsd: result.costUsdDelta,
      failure: result.ok ? null : (result.failure ?? "spawn_error"),
      tainted: this.taintedRuns.has(runId),
    });
    const detail: NonNullable<DetachedRunOutcome["run"]> = {
      account: turn.account,
      numTurns: result.numTurns,
      costUsd: result.costUsdDelta,
      failure: result.ok ? null : (result.failure ?? "spawn_error"),
      sessionId: result.sessionId,
    };
    if (!result.ok || this.stopping || cancelled) return { status: "failed", messageId: null, run: detail };
    const text = result.text.trim();
    if (text === "") return { status: "failed", messageId: null, run: detail };
    if (request.returnText) return { status: "completed", messageId: null, text, run: detail };
    // A tool call written as text does not go to the owner; the caller (wake, revival) falls back to its own
    // fallback, as on a failure.
    if (containsToolCallMarkup(text)) {
      this.deps.logger.warn({ event: "tool_markup_withheld", kind: request.kind }, "tool markup withheld");
      return { status: "failed", messageId: null };
    }
    const replied = await this.say(text, "reply", runId);
    // What a session's notice made the assistant say reaches the panel chat too.
    if (replied && request.kind === "notify_wake")
      await this.mirrorToPanel(text, this.deps.conversation?.store.singleTargetOfRun(runId) ?? undefined);
    return { status: replied ? "replied" : "failed", messageId: null };
  }

  /**
   * Single notice for the late messages that were NOT handled now (assistant paused or off). The text does not
   * tell the owner to resend anything; the messages stay stored and `wa agent catch-up` picks them up. It goes out
   * through the startup notice queue, which retries.
   */
  async digestStale(count: number, oldestAgeMs: number): Promise<void> {
    if (count <= 0) return;
    await this.announce(
      t("agentRuntime.pipeline.digestStale", { count, age: formatAge(oldestAgeMs) }),
      "notice",
      null,
    );
  }

  // ---- decision ------------------------------------------------------------------------------

  private rejectedByGuard(c: InboundCandidate, reason: IgnoreReason, now: number): IngestResult {
    if (c.seq > 0 && reason !== "duplicate") this.deps.store.inbox.setCursor(c.seq);
    if (!NO_ROW_REASONS.has(reason)) {
      const status = reason === "stale" ? "skipped_stale" : "skipped_policy";
      this.deps.store.inbox.begin(this.rowFor(c, now, status, reason));
      if (reason === "forwarded") this.rememberForwarded(c);
    }
    return this.ignored(reason);
  }

  private ignored(reason: IgnoreReason): IngestResult {
    return { decision: { trigger: false, reason }, done: Promise.resolve() };
  }

  /** After the commands: trigger decision, final row and enqueueing. */
  private afterCommands(c: InboundCandidate, options: IngestOptions, release: () => void): TriggerDecision {
    const decision = this.deps.policy.decideEligible(c);
    if (!decision.trigger) {
      this.skipRow(c, decision.reason);
      void this.explainSkip(c, decision.reason, options).then(release);
      return decision;
    }
    this.requestCache.set(c.messageId, { candidate: c, options });
    if (this.requestCache.size > REQUEST_CACHE_SIZE) {
      const oldest = this.requestCache.keys().next().value;
      if (oldest !== undefined) this.requestCache.delete(oldest);
    }
    this.detach(this.prepare(c, decision.origin, options, release));
    return decision;
  }

  private skipRow(c: InboundCandidate, reason: IgnoreReason): void {
    const status = reason === "paused" ? "skipped_paused" : "skipped_policy";
    this.deps.store.inbox.setStatus(c.messageId, status, { reason });
  }

  /** The owner only gets a reply when the reason is actionable (unsupported type, large audio). */
  private async explainSkip(
    c: InboundCandidate,
    reason: IgnoreReason,
    options: IngestOptions,
  ): Promise<void> {
    const audio = this.deps.config().audio;
    if (reason === "too_large") {
      await this.say(
        t("agentRuntime.pipeline.audioTooLarge", {
          seconds: audio.maxSeconds,
          megabytes: Math.round(audio.maxBytes / 1_048_576),
        }),
        "notice",
        null,
        options,
      );
    } else if (reason === "unsupported_kind") {
      await this.say(t("agentRuntime.pipeline.unsupportedKind", { kind: c.kind }), "notice", null, options);
    }
  }

  // ---- preparation (voice, image, document) and queue ----------------------------------------

  private async prepare(
    c: InboundCandidate,
    origin: RequestOrigin,
    options: PrepareOptions,
    release: () => void,
  ): Promise<void> {
    const item: WorkItem = {
      candidate: c,
      conversationId: c.conversationId,
      origin,
      text: c.text ?? "",
      attachmentPath: null,
      ...(options.capture ? { capture: options.capture } : {}),
      ...(options.web ? { web: options.web } : {}),
      settle: release,
    };
    try {
      // With an authenticator code pending, audio and images are not transcribed, echoed or passed on to the
      // model: the code must be typed (voice and photo would leave it in the chat and in the transcript).
      if ((origin === "voice" || origin === "image") && this.codeRequestPending()) {
        await this.refuseMediaWhileCodePending(c, options, release);
        return;
      }
      if (origin === "voice") {
        if (!(await this.transcribe(item, options))) return;
      } else if (origin === "image") {
        // The image goes to the model as an image (with or without a caption). Without a caption, it waits for the next
        // message from the owner (who usually asks about it) so both go in one turn; after the deadline, it goes alone.
        item.attachmentPath = await this.download(c);
        item.imageMime = c.media?.mimetype ?? null;
        if (item.text.trim() === "" && !options.collect && this.holdBareImage(item)) return;
      } else if (origin === "document") {
        const path = await this.download(c);
        this.finishRow(c, "done", "unsupported_kind");
        await this.say(
          path
            ? t("agentRuntime.pipeline.documentSaved", {
                name: oneLine(c.media?.fileName ?? t("agentRuntime.pipeline.defaultFileName"), 60),
              })
            : t("agentRuntime.pipeline.documentNotRead"),
          "notice",
          null,
          options,
        );
        release();
        return;
      }
    } catch (error) {
      this.deps.logger.error({ err: errorMessage(error) }, "could not prepare the request");
      this.finishRow(c, "failed", null);
      release();
      return;
    }
    if (options.collect) options.collect(item);
    else this.enqueue(item);
  }

  /** An authenticator code is expected (voice and images are not opened; also applies to `wa_read_message`). */
  codeRequestPending(): boolean {
    try {
      return this.deps.ownerIntents?.codeRequestPending?.() === true;
    } catch {
      return false;
    }
  }

  private async refuseMediaWhileCodePending(
    c: InboundCandidate,
    options: IngestOptions,
    release: () => void,
  ): Promise<void> {
    this.finishRow(c, "skipped_policy", "unsupported_kind");
    await this.say(t("agentRuntime.pipeline.waitingCodeMedia"), "notice", null, options);
    release();
  }

  /** Voice: transcribes, echoes and swaps the text. `false` = the request ended here (failure). */
  private async transcribe(item: WorkItem, options: IngestOptions): Promise<boolean> {
    const c = item.candidate;
    const audio = this.deps.audio;
    if (!audio) {
      this.finishRow(c, "skipped_policy", "unsupported_kind");
      await this.say(t("agentRuntime.pipeline.audioUnavailable"), "notice", null, options);
      item.settle();
      return false;
    }
    const controller = new AbortController();
    this.preparing.add(controller);
    try {
      const result = options.audioPath
        ? await audio.transcribeFile(options.audioPath, controller.signal)
        : await audio.transcribeMessage(
            { id: c.messageId, chatJid: c.chatJid, kind: c.kind, media: c.media },
            controller.signal,
          );
      if (controller.signal.aborted) {
        this.finishRow(c, "cancelled", null);
        item.settle();
        return false;
      }
      // A recording sent in the panel chat may carry a typed caption: the request is the caption and the transcript.
      const caption = item.web ? item.text.trim() : "";
      item.text = result.text.trim();
      if (item.text === "") {
        this.finishRow(c, "failed", "empty");
        await this.say(t("agentRuntime.pipeline.audioNothingHeard"), "notice", null, options);
        item.settle();
        return false;
      }
      if (this.codeRequestPending()) {
        // The code request opened while transcribing: the text (which may be the code) is discarded without an echo.
        item.text = "";
        await this.refuseMediaWhileCodePending(c, options, item.settle);
        return false;
      }
      // Before the echo, the corrected reading of names and terms (a tool-less run with only the owner's data). The raw
      // one is stored for audit and is used when the correction fails, times out or comes back in the wrong format.
      const raw = item.text;
      const correctionStart = Date.now();
      const fixed = await this.fixTranscript(raw, controller.signal);
      // Timing of each audio step (download, ffmpeg, Whisper, correction) and which transcriber ran; no text.
      this.deps.logger.info(
        {
          event: "voice_timing",
          ...(result.timings ?? {}),
          correctionMs: Date.now() - correctionStart,
          correction: fixed.outcome,
          transcriber: result.transcriber,
          whisperPromptChars: result.promptChars ?? 0,
          audioMs: result.durationMs,
        },
        "voice note timing",
      );
      if (controller.signal.aborted) {
        this.finishRow(c, "cancelled", null);
        item.settle();
        return false;
      }
      item.text = caption === "" ? fixed.text : `${caption}\n\n${fixed.text}`;
      if (fixed.text !== raw) item.rawTranscript = raw;
      this.recordVoiceTranscript(c, raw, fixed);
      if (this.codeRequestPending()) {
        // The code request opened while correcting: same discard as above.
        item.text = "";
        await this.refuseMediaWhileCodePending(c, options, item.settle);
        return false;
      }
      if (item.web) {
        // The chat shows the transcript on the owner's own message instead of an echo line.
        this.emitTurn(item.conversationId, {
          kind: "transcript",
          turnId: item.web.turnId,
          messageId: c.messageId,
          text: fixed.text,
        });
      } else if (this.deps.config().audio.echoTranscript) {
        // Each echo part records the originating note, so quoting one part reaches the whole note.
        await this.say(
          t("agentRuntime.pipeline.gotAudio", { text: item.text }),
          "transcript_echo",
          null,
          options,
          c.messageId,
        );
      }
      return true;
    } catch (error) {
      if (controller.signal.aborted) {
        this.finishRow(c, "cancelled", null);
      } else {
        this.finishRow(c, "failed", null);
        const why = isAudioError(error) ? error.message : t("agentRuntime.pipeline.unexpectedError");
        await this.say(t("agentRuntime.pipeline.transcribeFailed", { why }), "notice", null, options);
      }
      item.settle();
      return false;
    } finally {
      this.preparing.delete(controller);
    }
  }

  /** Corrects the transcript through the same path as recovery. */
  private fixTranscript(raw: string, signal: AbortSignal): Promise<TranscriptFixResult> {
    return this.voice.correct(raw, signal);
  }

  /** Stores the raw and the effective transcript; a storage failure never brings the turn down. */
  private recordVoiceTranscript(c: InboundCandidate, raw: string, fixed: TranscriptFixResult): void {
    this.voice.record(c.chatJid, c.messageId, raw, fixed);
  }

  private async download(c: InboundCandidate): Promise<string | null> {
    if (!this.deps.host.downloadMedia || c.messageId.startsWith("sim:")) return null;
    try {
      return (await this.deps.host.downloadMedia({ chat: c.chatJid, messageId: c.messageId })).path;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "could not download media");
      return null;
    }
  }

  /**
   * Holds a caption-less image for `trigger.bareImageWaitMs`. The next owner message to reach the queue takes the held
   * ones along (one turn); if nothing arrives, they go alone when the deadline expires. `false` = no wait.
   */
  private holdBareImage(item: WorkItem): boolean {
    const wait = this.deps.config().trigger.bareImageWaitMs;
    if (wait <= 0 || this.stopping) return false;
    this.held.push(item);
    this.cancelHeldTimer?.();
    this.cancelHeldTimer = this.deps.clock.setTimer(() => {
      this.cancelHeldTimer = null;
      this.flushHeld();
    }, wait);
    return true;
  }

  /** Sends the held images to the queue (before the message that arrived, in the order they came). */
  private flushHeld(): void {
    this.cancelHeldTimer?.();
    this.cancelHeldTimer = null;
    const held = this.held;
    this.held = [];
    for (const item of held) this.enqueueOne(item);
  }

  /** `/cancel`, pause and shutdown: held images do not run. */
  private dropHeld(status: InboxRow["status"]): number {
    this.cancelHeldTimer?.();
    this.cancelHeldTimer = null;
    const held = this.held;
    this.held = [];
    for (const item of held) {
      this.finishRow(item.candidate, status, null);
      item.settle();
    }
    return held.length;
  }

  private enqueue(item: WorkItem): void {
    this.flushHeld();
    this.enqueueOne(item);
  }

  private enqueueOne(item: WorkItem): void {
    if (this.stopping) {
      this.finishRow(item.candidate, "interrupted", null);
      item.settle();
      return;
    }
    if (this.queue.enqueue(item) === "full") {
      this.finishRow(item.candidate, "skipped_policy", "rate_limited");
      this.failTurns([item], "limit");
      void this.say(t("agentRuntime.pipeline.busyQueue"), "notice", null, this.targetOf(item)).then(
        item.settle,
      );
      return;
    }
    if (item.web) {
      this.emitTurn(item.conversationId, {
        kind: "queued",
        turnId: item.web.turnId,
        position: this.queue.positionOf(item) ?? 0,
      });
    }
  }

  // ---- execution -----------------------------------------------------------------------------

  private async executeBatch(batch: WorkItem[], signal: AbortSignal): Promise<void> {
    const settleAll = () => {
      for (const item of batch) item.settle();
    };
    const captures = batch.map((i) => i.capture);
    // The queue never mixes conversations in a batch, so the first item names the conversation of the turn.
    const conversationId = batch[0]?.conversationId ?? ChannelId.WhatsApp;
    const allLate = batch.every((item) => item.late === true);
    // WhatsApp: when the owner wrote again while this turn worked, the reply quotes the message it answers, so he can
    // tell which of his messages it is about. A reply that sits right under his last message needs no quote.
    const sink = (text: string, purpose: SpokenPurpose, runId: string | null, noticeCode?: string) => {
      // Fixed-text notice from the daemon itself: goes into the trusted history (never the model's reply).
      if (purpose === "notice") this.recordTrusted("daemon", text, null, conversationId);
      // The recovery reply goes out through the startup-notice queue, which retries if sending fails.
      if (allLate) return this.announce(text, purpose, runId);
      return this.sayBatch(
        text,
        purpose,
        runId,
        captures,
        batch.length,
        conversationId,
        noticeCode,
        // Decided when the reply goes out, not when the turn starts: the owner may write in between.
        purpose === "reply" ? this.quoteTargetOf(batch, conversationId) : undefined,
      );
    };
    /** The run whose turn events are open, so the end of this function closes them. */
    let tracked: string | null = null;
    const finishAll = (status: InboxRow["status"], reason: IgnoreReason | null, runId?: string) => {
      for (const item of batch) {
        this.deps.store.inbox.setStatus(item.candidate.messageId, status, {
          reason,
          ...(runId ? { runId } : {}),
        });
      }
    };

    const park = (retryAt?: number, runId?: string) => this.parkOwnerBatch(batch, retryAt, runId);
    // A batch the resumer brought back (late recovery) that is parked again: the owner already got the notice that it
    // was kept, and the resumer says when it comes back; a second notice for the same request would only repeat it.
    const reparked = batch.every((item) => item.late === true);

    try {
      if (signal.aborted) {
        finishAll("cancelled", null);
        this.failTurns(batch, "cancelled");
        return;
      }
      if (this.isPaused()) {
        finishAll("skipped_paused", "paused");
        this.failTurns(batch, "cancelled");
        return;
      }
      await this.deps.refreshAdvice?.().catch(() => undefined);
      const verdict = this.deps.limiter.check();
      if (!verdict.ok) {
        finishAll("skipped_policy", "rate_limited");
        const relayed = await this.relayWhileLimited(batch);
        // Every account at its plan limit: a request that was not relayed is kept and resumed when one comes back.
        const parked = verdict.reason === "blocked" && relayed === null && park(verdict.retryAt);
        if (parked && reparked && relayed === null) return;
        const notice = parked ? usageWaitNotice(verdict.retryAt, this.deps.clock.now()) : verdict.message;
        await sink(
          relayed === null ? notice : `${notice}\n\n${relayed}`,
          "notice",
          null,
          verdict.reason === "blocked" ? NoticeCode.UsageWait : undefined,
        );
        this.failTurns(batch, "limit");
        return;
      }

      const config = this.deps.config();
      const now = this.deps.clock.now();
      const session = this.sessions.prepare(conversationId);
      // A session that is being replaced gets its continuity summary first (ADR 0006); a failure only means the new
      // session starts without a fresh one, as rotation always did.
      const continuity = continuityApplies(conversationId, config.continuity);
      const summaryWrittenAt =
        continuity && session.rotated
          ? await this.writeSummary(conversationId, session.previousStartedAt, signal)
          : null;
      const summary = continuity ? this.storedSummary(conversationId) : null;
      const runId = `run_${randomUUID()}`;
      // Images of the turn and the quote chain (text, transcript and image of each link).
      const quote = await this.quoteContext(batch);
      const webQuotes = this.webQuotesOf(batch);
      const webContext = this.webContextOf(batch);
      const webBlocks = buildWebContextBlocks(webContext);
      const media = await this.turnMedia(batch, now, quote);
      const requests: TurnRequest[] = batch.map((item) => {
        const image = media.requestImage.get(item.candidate.messageId);
        return {
          text: item.text,
          origin: item.origin,
          at: item.candidate.timestamp,
          ...(image ? { image } : {}),
          ...(item.rawTranscript ? { rawTranscript: item.rawTranscript } : {}),
          ...(item.late ? { late: true } : {}),
        };
      });
      const memory = this.deps.memoryInjector?.build(requests.map((r) => r.text).join("\n"), {
        budgetChars: config.memory.injectBudgetChars,
        ...(session.resume && session.conversation.memoryHashSent
          ? { alreadySentHash: session.conversation.memoryHashSent }
          : {}),
      });
      const forwarded = this.takeForwarded(now);
      const openQuestions = this.deps.openQuestionsBlock?.() ?? null;
      const daemonState = await this.daemonState();
      const quotedBlock =
        media.chainBlock ?? (quote ? buildQuotedBlock(quote) : buildQuotedTextBlocks(webQuotes));
      // Before recording this batch's utterances (the "did the owner speak afterwards?" check reads the trusted record).
      const pending = quotedBlock ? null : await this.pendingQuestion(now);
      this.rememberPendingReply(runId, pending);
      const conversationState = await this.conversationState(now);
      const topics = this.topics(now);
      // The panel fetch runs while the voice transcription below waits; it has its own short deadline.
      const panelFetch = this.panel(now);
      // A recent voice note from the owner that has no text yet is transcribed before the block, with a short deadline.
      await this.fillOwnerVoice(config.inbox.messageTtlHours, signal);
      const panel = await panelFetch;
      const ownerMessages = this.ownerMessages(
        now,
        batch.map((item) => item.candidate.messageId),
      );
      // Restarted conversation (rotation by contamination, turns, idleness or persona): the trusted history
      // goes in the prompt. Built BEFORE recording this batch's requests, so as not to repeat them.
      // Old answers marked as data (they read third-party content) are judged first: the ones the judge calls safe come
      // back as ordinary answers, which also stops a mark from feeding itself through the history.
      await this.clearJudgedHistory(conversationId, signal);
      const history = session.resume ? null : this.historyBlock(now, conversationId, summary !== null);
      // A retry in a new process (marker emitted twice) starts a new conversation and needs the history.
      const retryHistory = session.resume
        ? this.historyBlock(now, conversationId, summary !== null)
        : history;
      const summaryBlock = summary === null ? null : buildSummaryBlock(summary);
      const otherChannel = this.otherChannelRequests(conversationId);
      const promptInput: Parameters<typeof buildTurnPrompt>[0] = {
        requests,
        forwarded,
        ...(memory ? { memoryBlock: memory.block } : {}),
        ...(openQuestions ? { openQuestionsBlock: openQuestions } : {}),
        ...(daemonState ? { daemonStateBlock: daemonState } : {}),
        ...(conversationState ? { conversationStateBlock: conversationState } : {}),
        ...(topics ? { conversationTopicsBlock: topics.text } : {}),
        ...(panel ? { subjectsPanelBlock: panel.text } : {}),
        ...(ownerMessages ? { ownerMessagesBlock: ownerMessages } : {}),
        ...(history && history.text !== "" ? { historyBlock: history.text } : {}),
        ...(history?.earlierText ? { earlierHistoryBlock: history.earlierText } : {}),
        ...(summaryBlock && !session.resume ? { summaryBlock } : {}),
        ...(otherChannel ? { otherChannelRequestsBlock: otherChannel } : {}),
        ...(quotedBlock ? { quotedBlock } : {}),
        ...(pending ? { pendingQuestionBlock: buildPendingQuestionBlock(pending) } : {}),
        ...(webBlocks.text ? { webContextBlock: webBlocks.text } : {}),
        ...(batch.some((item) => item.lateChoose) ? { lateChoose: true } : {}),
        now,
      };
      const prompt = buildTurnPrompt(promptInput);
      // New conversation (other account, or the recoveries below in a new process): restarts with the trusted history
      // and the full memory (built only when it happens).
      let restart: { prompt: string; memoryHash: string | null } | null = null;
      const restartTurn = (): { prompt: string; memoryHash: string | null } => {
        if (restart) return restart;
        if (!session.resume) {
          restart = { prompt, memoryHash: memory?.hash ?? null };
          return restart;
        }
        const fullMemory = this.deps.memoryInjector?.build(requests.map((r) => r.text).join("\n"), {
          budgetChars: config.memory.injectBudgetChars,
        });
        restart = {
          prompt: buildTurnPrompt({
            ...promptInput,
            ...(retryHistory && retryHistory.text !== "" ? { historyBlock: retryHistory.text } : {}),
            ...(retryHistory?.earlierText ? { earlierHistoryBlock: retryHistory.earlierText } : {}),
            ...(summaryBlock ? { summaryBlock } : {}),
            ...(fullMemory ? { memoryBlock: fullMemory.block } : {}),
          }),
          memoryHash: fullMemory?.hash ?? null,
        };
        return restart;
      };
      for (const r of requests) this.recordTrusted("owner", r.text, null, conversationId);
      this.deps.conversation?.beginTurn(runId, { texts: requests.map((r) => r.text), quote });
      await this.noteOwnerNamed(runId);

      // Input taint: forwarded text is third-party, and a session that already read third-party content carries it
      // in `--resume` (tool results stay in the conversation).
      // The pending question and the replies of turns that read third parties enter as data and taint the
      // run, like forwarded text.
      // Of these, only the ones that are TEXT the judge can read may be released by its verdict (`judgeableInputs`).
      const judgeable = this.judgeableInputs({ forwarded, pending, chain: media.chain });
      const alwaysTaints =
        history?.carriesTaintedText === true ||
        // A message of the chat that an earlier turn wrote after reading third-party text is data, like the chain above;
        // one such quote among several is enough.
        webQuotes.some(isTaintedQuote) ||
        // The dossiers of the pending items the owner pointed at hold third-party text.
        webBatchHasDossiers(batch) ||
        // A request of the daemon that came from a session, a program or a run that read third-party content stays tainted
        // when the owner takes it to the assistant: its text is data and the turn does not gain the owner's trust.
        webContext.ownerRequests.some((ref) => ref.detail.tainted) ||
        (session.resume && this.isSessionTainted(session.sessionId));
      if (alwaysTaints || (judgeable.present && !(await this.judgedSafe(judgeable, signal)))) {
        this.taintedRuns.add(runId);
      }
      // The turn saw `unverified` text (now or earlier in the same conversation): no directive is recorded.
      if (
        memory?.includesUnverified === true ||
        topics?.includesUnverified === true ||
        webBlocks.includesUnverified ||
        (session.resume && this.unverifiedContextSessions.has(session.sessionId))
      ) {
        this.unverifiedContextRuns.add(runId);
        this.unverifiedContextSessions.add(session.sessionId);
      }
      const token = this.deps.runTokens.issue(runId);
      const inboxIds = batch.map((i) => i.candidate.messageId);
      const record: RunRecord = {
        runId,
        // A turn made only of late messages from the owner has its own trigger (relay authorized by the owner).
        triggerKind: batch.some((i) => i.candidate.source === "simulated")
          ? "simulated"
          : allLate
            ? "late_recovery"
            : isTypedOwnerWebBatch(batch)
              ? "web_owner"
              : (batch[0]?.candidate.source ?? "phone"),
        inboxIds,
        startedAt: now,
        endedAt: null,
        status: "running",
        claudeSessionId: session.sessionId,
        model: config.runner.model,
        numTurns: null,
        costUsd: null,
        failure: null,
        tainted: false,
        delegatedSessionId: null,
      };
      this.deps.store.runs.insert(record);
      const hash = this.deps.runTokens.hashOf(runId);
      if (hash) this.deps.store.runs.setTokenHash(runId, hash);
      finishAll("running", null, runId);
      this.currentRunId = runId;
      this.toolsCalled.set(runId, []);
      if (webContext.ownerRequests.length > 0) {
        this.ownerRequestsOfRun.set(
          runId,
          webContext.ownerRequests.map((ref) => ref.key),
        );
      }
      this.observe(() => this.deps.runObserver?.begin(runId));
      const channel = this.channels.get(conversationId);
      channel?.setActivity("working");
      if (session.rotated) {
        this.emitTurn(conversationId, { kind: "rotated", summaryAt: summaryWrittenAt });
      }
      const track = this.beginTurn(runId, batch, conversationId);
      if (track) tracked = runId;

      let result: ClaudeRunResult;
      let markupFallback = false;
      let autoRetry: AutoRetryState = "none";
      let callsOfRun: ToolCallRecord[] = [];
      try {
        const extraInstructions = this.deps.conversationInstructions?.(conversationId)?.text;
        const launch = this.deps.buildLaunch(
          runId,
          token,
          extraInstructions === undefined ? undefined : { extraInstructions },
        );
        const request: RunnerRequest = {
          runId,
          prompt,
          sessionId: session.sessionId,
          resume: session.resume,
          cwd: this.deps.workspaceDir,
          profile: launch.profile,
          mcpConfig: launch.mcpConfig,
          ...(launch.permissionServer ? { permissionServer: launch.permissionServer } : {}),
          signal,
          limits: {
            wallClockMs: config.runner.wallClockSec * 1000,
            idleMs: config.runner.idleSec * 1000,
            maxTurns: config.runner.maxTurns,
            maxBudgetUsd: config.runner.maxBudgetUsdPerRun,
          },
          onEvent: (event) => this.onEvent(runId, event),
          // Only a channel that shows the text while it is written gets the partial text; the others get the whole reply.
          ...(track && channel?.capabilities.streaming
            ? { onTextDelta: (delta: TextDelta) => this.onTextDelta(runId, delta.text) }
            : {}),
          previousCostUsdTotal: session.resume ? session.conversation.sessionLastTotalCost : 0,
          approvalPending: () => this.hasPendingApproval(runId),
          ...(media.images.length > 0 ? { images: media.images } : {}),
          taskClass: "assistant-turn",
          mainConversation: {
            restartPrompt: () => restartTurn().prompt,
            onRestart: () => {
              if (retryHistory?.carriesTaintedText === true) this.taintedRuns.add(runId);
            },
          },
          // The same object goes into the recoveries below, which spread `request`: once a tool has run, none of them
          // switches accounts.
          turn: { account: null, ranTools: false },
        };
        result = await this.runWithRecovery(request, signal);
        // Stopped midway (deadline, idleness, process ended, `claude` error). Instead of asking the owner to type /retry,
        // the daemon tries ONCE in a new process and a new conversation (the dead conversation may have been left with a
        // call without a result, which breaks `--resume`). The note names every action with effects that already ran or
        // may have run, so the model does not repeat it; `/cancel`, pause, shutdown and a pending approval do not retry.
        if (!result.ok && isAutoRetryable(result.failure)) {
          const skip = this.autoRetrySkip(runId, signal);
          if (skip === null) {
            const failed = result;
            const calls = [...(this.toolsCalled.get(runId) ?? [])];
            this.deps.logger.warn(
              { event: "run_auto_retry", failure: failed.failure, toolCalls: calls.length },
              "run failed midway; retrying once in a fresh process",
            );
            if (retryHistory?.carriesTaintedText === true) this.taintedRuns.add(runId);
            const retried = await this.runWithRecovery(
              {
                ...request,
                prompt: `${restartTurn().prompt}\n\n${autoRetryNote({ failure: failed.failure, calls, limits: config.runner })}`,
                sessionId: randomUUID(),
                resume: false,
                previousCostUsdTotal: 0,
              },
              signal,
            );
            result = { ...mergeRuns(failed, retried), costUsdTotal: retried.costUsdTotal };
            autoRetry = "retried";
            if (result.ok) this.deps.logger.info({ event: "run_auto_retry_ok" }, "automatic retry answered");
          } else if (skip !== "cancelled") {
            autoRetry = skip;
          }
        }
        // Reply with a tool call written as text. Continues the SAME session once, asking for the real call; the run,
        // the token and the conversation turn stay the same, so nothing already done is repeated.
        if (result.ok && containsToolCallMarkup(result.text) && !signal.aborted && !this.stopping) {
          this.deps.logger.warn({ event: "tool_markup_withheld", attempt: 1 }, "tool markup withheld");
          // The continuation stays on the account that answered: restarting on another would repeat the whole turn.
          const { images: _sentAlready, mainConversation: _stays, ...continuation } = request;
          const second = await this.runWithRecovery(
            {
              ...continuation,
              prompt: toolMarkupContinuation(),
              sessionId: result.sessionId,
              resume: true,
              previousCostUsdTotal: result.costUsdTotal,
            },
            signal,
          );
          result = mergeRuns(result, second);
          if (result.ok && containsToolCallMarkup(result.text)) {
            this.deps.logger.warn({ event: "tool_markup_withheld", attempt: 2 }, "tool markup withheld");
            // Instead of asking the owner to type /retry, the daemon tries ONCE in a new process and a new conversation
            // (the previous conversation already has the markup, which pulls in more markup). The tools that already ran
            // are named so they are not repeated; a repeated note to the inbox is blocked by the daemon anyway.
            const before = result;
            let fresh: ClaudeRunResult | null = null;
            if (!signal.aborted && !this.stopping) {
              if (retryHistory?.carriesTaintedText === true) this.taintedRuns.add(runId);
              fresh = await this.runWithRecovery(
                {
                  ...request,
                  prompt: `${restartTurn().prompt}\n\n${toolMarkupFreshRetryNote((this.toolsCalled.get(runId) ?? []).map((call) => call.name))}`,
                  sessionId: randomUUID(),
                  resume: false,
                  previousCostUsdTotal: 0,
                },
                signal,
              );
            }
            if (fresh?.ok && !containsToolCallMarkup(fresh.text)) {
              this.deps.logger.info({ event: "tool_markup_fresh_retry_ok" }, "fresh retry answered");
              result = { ...mergeRuns(before, fresh), costUsdTotal: fresh.costUsdTotal };
            } else {
              this.deps.logger.warn({ event: "tool_markup_withheld", attempt: 3 }, "tool markup withheld");
              const merged = fresh ? mergeRuns(before, fresh) : before;
              result = {
                ...merged,
                ok: true,
                text: before.text,
                sessionId: before.sessionId,
                costUsdTotal: before.costUsdTotal,
              };
              delete result.failure;
              delete result.usageLimitResetsAt;
              markupFallback = true;
            }
          }
        }
      } catch (error) {
        this.deps.logger.error({ err: errorMessage(error) }, "runner threw");
        result = {
          ok: false,
          text: "",
          sessionId: session.sessionId,
          numTurns: 0,
          costUsdDelta: 0,
          costUsdTotal: 0,
          permissionDenials: [],
          failure: "spawn_error",
        };
        this.recordLaunchError();
      } finally {
        this.deps.runTokens.revoke(runId);
        this.observe(() => this.deps.runObserver?.end(runId));
        this.currentRunId = null;
        callsOfRun = this.toolsCalled.get(runId) ?? [];
        this.toolsCalled.delete(runId);
        this.ownerRequestsOfRun.delete(runId);
        channel?.setActivity("idle");
        this.deps.conversation?.endTurn(runId);
      }
      this.deps.approvals?.cancelRun(runId, "run ended");

      if (this.stopping) {
        // Shutdown: rows stay `running` so the next startup sweep notifies the owner.
        return;
      }
      // Whoever answered was not the resumed conversation (account switch or recovery in a new process): the session is
      // new and the memory sent is the full one from the restart.
      const fresh = result.conversationRestarted === true || result.sessionId !== session.sessionId;
      const answered = {
        fresh,
        memoryHash: fresh ? restartTurn().memoryHash : (memory?.hash ?? null),
        conversationId,
      };
      await this.finishRun(record, result, signal, answered, sink, finishAll, {
        markupFallback,
        autoRetry,
        calls: callsOfRun,
        park,
        reparked,
      });
      this.endTurn(runId, result, signal.aborted);
    } finally {
      if (tracked !== null) this.turns.delete(tracked);
      settleAll();
    }
  }

  private async finishRun(
    record: RunRecord,
    result: ClaudeRunResult,
    signal: AbortSignal,
    answered: { fresh: boolean; memoryHash: string | null; conversationId: ConversationId },
    sink: (text: string, purpose: SpokenPurpose, runId: string | null, noticeCode?: string) => Promise<void>,
    finishAll: (status: InboxRow["status"], reason: IgnoreReason | null, runId?: string) => void,
    outcome: {
      markupFallback: boolean;
      autoRetry: AutoRetryState;
      calls: readonly ToolCallRecord[];
      /** Parks the batch's requests until an account comes back; `false` = it cannot be parked. */
      park?: (retryAt: number | undefined, runId: string) => boolean;
      /** The batch was already parked once and brought back: no second "kept it" notice. */
      reparked?: boolean;
    } = {
      markupFallback: false,
      autoRetry: "none",
      calls: [],
    },
  ): Promise<void> {
    const { markupFallback } = outcome;
    const store = this.deps.store;
    const cancelled = signal.aborted && !result.ok;
    const ended = this.deps.clock.now();
    store.runs.update(record.runId, {
      endedAt: ended,
      status: result.ok ? "ok" : cancelled ? "cancelled" : "error",
      claudeSessionId: result.sessionId,
      numTurns: result.numTurns,
      costUsd: result.costUsdDelta,
      failure: result.ok ? null : (result.failure ?? "spawn_error"),
      tainted: this.taintedRuns.has(record.runId),
      // Duty measurement (ADR 0007): the panel write and control tools the turn called, whatever their outcome.
      panelWriteCalls: countPanelWriteCalls(outcome.calls),
    });
    this.sessions.update(answered.conversationId, {
      ok: result.ok,
      sessionId: result.sessionId,
      costUsdTotal: result.costUsdTotal,
      fresh: answered.fresh,
      memoryHash: answered.memoryHash,
      contextPercent: result.contextPercent ?? null,
    });

    if (result.ok) {
      this.deps.limiter.recordSuccess();
      finishAll("done", null, record.runId);
      // The continuation also wrote the tool call as text: the owner gets the fixed sentence, never the markup.
      if (markupFallback) {
        await sink(toolMarkupFallback(), "notice", record.runId);
        await this.noticeBackendSwitch(result, sink, record.runId);
        return;
      }
      // The daemon just asked for the authenticator code (its message already names the session and the deadline) and
      // the model ended with no text, as the tool note instructs: the owner gets a single message, not a "Done." too.
      if (isBlankReply(result.text) && this.codeRequestPending()) return;
      // The model's text is sent as written. The truth lives in `<daemon_state>` and in the tool notes, and the code
      // request itself is a daemon message.
      const original = isBlankReply(result.text) ? "Done." : result.text;
      // Every reply goes back into the history; a tainted run's reply is marked as data when read.
      this.recordTrusted("assistant", original, record.runId, answered.conversationId);
      if (this.taintedRuns.has(record.runId)) this.deps.conversation?.recordTaintedAnswer(record.runId);
      await sink(original, "reply", record.runId);
      await this.noticeBackendSwitch(result, sink, record.runId);
      return;
    }
    if (cancelled) {
      finishAll("cancelled", null, record.runId);
      return;
    }
    const now = this.deps.clock.now();
    // The run hit the limit and every account is now blocked: when it did nothing yet, the request is kept (not
    // failed) and resumed on its own. After tool calls it stays failed: running it again could repeat their effects.
    const wait =
      result.failure === "usage_limit" && outcome.calls.length === 0 ? this.deps.limiter.check() : null;
    const parkedAt =
      wait !== null && !wait.ok && wait.reason === "blocked" && outcome.park?.(wait.retryAt, record.runId)
        ? wait
        : null;
    if (parkedAt !== null) {
      if (outcome.reparked !== true)
        await sink(usageWaitNotice(parkedAt.retryAt, now), "notice", record.runId, NoticeCode.UsageWait);
    } else {
      finishAll("failed", null, record.runId);
      await sink(
        failureNotice({
          result,
          config: this.deps.config(),
          autoRetry: outcome.autoRetry,
          calls: outcome.calls,
          usageLimit: (resetsAt) => usageLimitNotice(resetsAt === null ? null : toEpochMs(resetsAt), now),
        }),
        "notice",
        record.runId,
      );
    }
    // With more than one account in the class, the usage limit is handled by the queue (per-account block and limiter
    // wait): one account at its limit and another logged out do not pause the assistant. With a single account, it
    // counts toward the circuit breaker.
    if (result.failure === "usage_limit" && result.usageLimitQueued) return;
    const breaker = this.deps.limiter.recordFailure();
    if (breaker.tripped) {
      this.pause(t("agentRuntime.pipeline.breakerReason", { count: breaker.failures }));
      await sink(
        t("agentRuntime.pipeline.breakerPaused", { count: breaker.failures }),
        "notice",
        record.runId,
        NoticeCode.Paused,
      );
    }
  }

  /**
   * Why NOT to retry on its own right now (`null` = may retry). `/cancel` aborts the signal; a pause (command or
   * file) and shutdown also block it, and so does an open approval request from the run (another attempt would open
   * a second card for the same action, and the owner can still answer the first).
   */
  private autoRetrySkip(
    runId: string,
    signal: AbortSignal,
  ): "cancelled" | "paused" | "approval_pending" | null {
    if (signal.aborted || this.stopping) return "cancelled";
    if (this.isPaused()) return "paused";
    if (this.hasPendingApproval(runId)) return "approval_pending";
    return null;
  }

  /**
   * Runs, and if the run never got to run the model (`startup_timeout`, `tools_unavailable`), repeats once after a
   * short pause. A new session gets another id (the dead attempt may have created the session file).
   */
  private async runWithRecovery(request: RunnerRequest, signal: AbortSignal): Promise<ClaudeRunResult> {
    let current = request;
    let result = await this.deps.runner.run(current);
    for (let attempt = 1; attempt <= STARTUP_RETRIES; attempt++) {
      if (result.ok || !STARTUP_FAILURES.has(result.failure ?? "") || signal.aborted || this.stopping) break;
      this.deps.logger.warn(
        { event: "run_startup_retry", failure: result.failure, attempt },
        "run did not start; retrying",
      );
      this.recordLaunchError();
      await this.delay(this.deps.startupRetryDelayMs ?? DEFAULT_STARTUP_RETRY_DELAY_MS, signal);
      if (signal.aborted || this.stopping) break;
      current = { ...current, sessionId: current.resume ? current.sessionId : randomUUID() };
      const next = await this.deps.runner.run(current);
      // The cost of the call that did not start (and of the accounts it tried before) stays in the budget; the total
      // is that of the last attempt's session.
      result = { ...next, costUsdDelta: result.costUsdDelta + next.costUsdDelta };
    }
    return result;
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        cancel();
        resolve();
      };
      const cancel = this.deps.clock.setTimer(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** The reply came from a different queue account than last time; the owner is told so, and why. */
  private async noticeBackendSwitch(
    result: ClaudeRunResult,
    sink: (text: string, purpose: SpokenPurpose, runId: string | null, noticeCode?: string) => Promise<void>,
    runId: string,
  ): Promise<void> {
    if (!result.backendSwitch || result.backendId === undefined) return;
    let notice = backendSwitchNotice(
      result.backendId,
      result.backendSwitch,
      result.conversationRestarted === true,
      this.deps.clock.now(),
    );
    const answered = this.deps.config().backends.find((entry) => entry.id === result.backendId);
    if (answered && isOpenAiHttpBackend(answered)) {
      notice += t("agentRuntime.pipeline.turn9router");
    } else if (answered && isAgentCliBackend(answered)) {
      notice += t("agentRuntime.pipeline.turnCursor");
    } else if (answered && isGatewayBackend(answered)) {
      const model = t("agentRuntime.pipeline.turnModel", { model: answered.model });
      notice += t("agentRuntime.pipeline.turnGateway", {
        name: describeBackend(answered).displayName,
        model,
      });
      if (answered.lastResort) notice += t("agentRuntime.pipeline.turnLastResort");
    }
    await sink(notice, "notice", runId, NoticeCode.AccountSwitched);
  }

  /** The owner's last requests on the channels other than this conversation's, for `<other_channel_requests>`. */
  private otherChannelRequests(conversationId: ConversationId): string | null {
    try {
      const other = CHANNEL_IDS.find((id) => id !== conversationId);
      if (other === undefined) return null;
      return buildOtherChannelRequestsBlock(this.deps.store.trustedLog.recent(0, 40, other), other);
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "other channel requests read failed");
      return null;
    }
  }

  /** Writes to the trusted log; a write failure never breaks the turn. */
  private recordTrusted(
    kind: "owner" | "daemon" | "assistant",
    text: string,
    runId: string | null = null,
    conversationId: ConversationId = ChannelId.WhatsApp,
  ): void {
    if (text.trim() === "") return;
    try {
      this.deps.store.trustedLog.add({ kind, text, at: this.deps.clock.now(), runId, conversationId });
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "trusted log write failed");
    }
  }

  /** The summary the conversation has now, or `null`. */
  private storedSummary(conversationId: ConversationId): StoredSummary | null {
    const row = this.deps.store.conversations.get(conversationId);
    return row?.summaryText != null && row.summaryAt !== null
      ? { text: row.summaryText, at: row.summaryAt }
      : null;
  }

  /**
   * The short turn that writes the continuity summary of a conversation whose session is being replaced. It runs on its
   * own ephemeral session with no tools at all, and its prompt is built only from the owner's messages and the clean
   * answers of the assistant in this conversation (the trusted log), plus the summary it had. Returns when the new
   * summary was stored, or `null` when none was written (nothing new to say, the turn failed, was refused by a limit,
   * or was cancelled): the caller then rotates as it always did.
   */
  private async writeSummary(
    conversationId: ConversationId,
    previousStartedAt: number | null,
    signal: AbortSignal,
  ): Promise<number | null> {
    const store = this.deps.store;
    const settings = this.deps.config().continuity;
    try {
      const now = this.deps.clock.now();
      const previous = this.storedSummary(conversationId);
      const edited = store.conversations.get(conversationId)?.summaryEdited === true;
      // What the previous summary has not covered: from the start of the session that is ending (or from the summary,
      // when that is older), or everything the log kept when there was no summary.
      const since = previous === null ? 0 : Math.min(previous.at, previousStartedAt ?? previous.at);
      const material = summaryMaterial(store.trustedLog.recent(since, 400, conversationId), since);
      const prompt = buildSummaryPrompt({
        material,
        previous,
        edited,
        maxChars: settings.maxSummaryChars,
        now,
      });
      if (prompt === null) return null;
      const handle = this.startDetached({
        prompt,
        kind: "context_summary",
        tainted: false,
        noTools: true,
        returnText: true,
        quiet: true,
      });
      const cancel = (): void => handle.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      let outcome: DetachedRunOutcome;
      try {
        outcome = await handle.outcome;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
      const text =
        outcome.status === "completed" ? finishSummary(outcome.text ?? "", settings.maxSummaryChars) : null;
      if (text === null) {
        this.deps.logger.warn(
          { event: "context_summary_failed", conversationId, status: outcome.status },
          "the continuity summary was not written",
        );
        return null;
      }
      const at = this.deps.clock.now();
      store.conversations.patch(conversationId, { summaryText: text, summaryAt: at, summaryEdited: false });
      return at;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error), conversationId }, "the continuity summary failed");
      return null;
    }
  }

  /** The content judge, for the readers that open third-party content during a run. */
  contentJudge(): PipelineDeps["taintJudge"] {
    return this.deps.taintJudge;
  }

  /** Answers the judge called safe (by when and text), so the history shows them as ordinary answers. In memory. */
  private readonly clearedHistory = new Set<string>();

  private recentTrusted(since: number, limit: number, conversationId: ConversationId): TrustedEntry[] {
    return this.deps.store.trustedLog
      .recent(since, limit, conversationId)
      .map((e) =>
        e.tainted === true && this.clearedHistory.has(clearedKey(e)) ? { ...e, tainted: false } : e,
      );
  }

  /** Judges the answers still marked in the history (newest first, within the judge's per-turn cap). */
  private async clearJudgedHistory(conversationId: ConversationId, signal: AbortSignal): Promise<void> {
    const judge = this.deps.taintJudge;
    if (!judge?.enabled) return;
    try {
      const marked = this.deps.store.trustedLog
        .recent(0, 200, conversationId)
        .filter(
          (e) => e.kind === "assistant" && e.tainted === true && !this.clearedHistory.has(clearedKey(e)),
        )
        .reverse();
      if (marked.length === 0) return;
      const results = await judge.assess(
        marked.map((e): JudgeItem => ({ kind: "assistant_reply", text: e.text })),
        signal,
      );
      if (this.clearedHistory.size > 4_000) this.clearedHistory.clear();
      marked.forEach((e, i) => {
        if (results[i]?.safe === true) this.clearedHistory.add(clearedKey(e));
      });
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "the judge could not clear the history marks");
    }
  }

  /** The inputs of a turn whose mark the judge may release: the text of each, and whether anything else is in them. */
  private judgeableInputs(input: {
    forwarded: readonly ForwardedContext[];
    pending: { replyText: string; fromTaintedTurn: boolean } | null;
    chain: QuoteChain | null;
  }): { present: boolean; unjudgeable: boolean; items: JudgeItem[] } {
    const items: JudgeItem[] = [];
    let unjudgeable = false;
    let present = false;
    for (const f of input.forwarded) {
      present = true;
      if (f.text.trim() === "") unjudgeable = true;
      else items.push({ kind: "message", text: f.text });
    }
    if (input.pending?.fromTaintedTurn === true) {
      present = true;
      items.push({ kind: "pending_question", text: input.pending.replyText });
    }
    if (input.chain?.tainted === true) {
      present = true;
      for (const hop of input.chain.hops) {
        if (hop.status !== "ok" || hop.trusted !== false) continue;
        // An image or a hop with no text cannot be read as text: it keeps the mark.
        if (hop.image || (hop.text ?? "").trim() === "") unjudgeable = true;
        else
          items.push({
            kind: hop.author === "assistant" ? "assistant_reply" : "quoted_message",
            text: hop.text as string,
          });
      }
    }
    return { present, unjudgeable, items };
  }

  /** With the judge on: every readable input judged safe and nothing unreadable among them. Off: never (the mark stays). */
  private async judgedSafe(
    inputs: { unjudgeable: boolean; items: JudgeItem[] },
    signal: AbortSignal,
  ): Promise<boolean> {
    const judge = this.deps.taintJudge;
    if (!judge?.enabled || inputs.unjudgeable) return false;
    try {
      return await judge.allSafe(inputs.items, signal);
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "the content judge failed: the mark stays");
      return false;
    }
  }

  /**
   * The history a restarted conversation receives. Without a continuity summary it is the block a restart always had.
   * With one, the web conversation holds the configured number of last literal messages with no age limit (the summary
   * covers what the 24-hour window drops). WhatsApp keeps its block exactly as it was (24 hours, the owner's last
   * messages and the answers since the oldest) and the summary is an addition: the last literal messages the window
   * does not already carry come in `earlierText`, so nothing the window had is removed or duplicated.
   */
  private historyBlock(
    now: number,
    conversationId: ConversationId,
    withSummary = false,
  ): RestartHistory | null {
    try {
      const { recentMessages } = this.deps.config().continuity;
      if (withSummary && conversationId !== ChannelId.WhatsApp) {
        const block = buildHistoryBlock(
          this.recentTrusted(0, Math.max(80, recentMessages * 4), conversationId),
          now,
          { lastMessages: recentMessages, maxAgeMs: Number.POSITIVE_INFINITY },
        );
        return block ? { ...block, earlierText: null } : null;
      }
      const window = buildHistoryBlock(this.recentTrusted(now - HISTORY_MAX_AGE_MS, 80, conversationId), now);
      if (!withSummary) return window ? { ...window, earlierText: null } : null;
      const earlier = buildEarlierHistoryBlock(
        this.recentTrusted(0, Math.max(80, recentMessages * 4), conversationId),
        recentMessages,
        window,
      );
      if (window === null && earlier === null) return null;
      return {
        text: window?.text ?? "",
        entries: [...(window?.entries ?? []), ...(earlier?.entries ?? [])],
        carriesTaintedText: window?.carriesTaintedText === true || earlier?.carriesTaintedText === true,
        earlierText: earlier?.text ?? null,
      };
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "trusted history read failed");
      return null;
    }
  }

  /** The owner's quote of an assistant output: the most recent one in the batch that the ledger recognizes. */
  private async quoteContext(batch: readonly WorkItem[]): Promise<QuoteContext | null> {
    const conversation = this.deps.conversation;
    const self = this.deps.host.selfJid();
    if (!conversation || self === null) return null;
    for (const item of [...batch].reverse()) {
      const quotedId = item.candidate.quotedMessageId;
      if (quotedId === null || item.candidate.chatJid !== self) continue;
      try {
        const channel = this.channels.get(item.conversationId);
        const found = await channel?.quoteOf?.({ conversationId: item.conversationId, messageId: quotedId });
        const quote = conversation.quoteOf(self, quotedId, found?.text ?? null);
        if (quote) return quote;
      } catch (error) {
        this.deps.logger.warn({ err: errorMessage(error) }, "could not read the quoted message");
      }
    }
    return null;
  }

  /**
   * Images the model sees this turn (the batch's own first, then those from the quote chain) and the
   * `<quoted_chain>` block. A read failure never breaks the turn: the image becomes a note ("not attached").
   */
  private async turnMedia(
    batch: readonly WorkItem[],
    now: number,
    quote: QuoteContext | null,
  ): Promise<{
    images: ModelImage[];
    requestImage: Map<string, { label: string } | { note: string }>;
    chain: QuoteChain | null;
    chainBlock: string | null;
  }> {
    const images: ModelImage[] = [];
    const requestImage = new Map<string, { label: string } | { note: string }>();
    const labelOf = new Map<string, string>();
    for (const item of batch) {
      const photos = (item.web?.files ?? []).filter((file) => file.kind === "image");
      if (photos.length > 0) {
        const labels: string[] = [];
        for (const photo of photos) {
          const loaded = await loadModelImage(photo.path, photo.mime);
          if (!loaded.ok) {
            requestImage.set(item.candidate.messageId, { note: loaded.reason });
            continue;
          }
          images.push(loaded.image);
          labels.push(t("agentRuntime.pipeline.imageLabel", { n: images.length }));
        }
        if (labels.length > 0) requestImage.set(item.candidate.messageId, { label: labels.join(", ") });
      }
      if (item.origin !== "image") continue;
      const id = item.candidate.messageId;
      if (!item.attachmentPath) {
        requestImage.set(id, { note: "the daemon could not download it" });
        continue;
      }
      const loaded = await loadModelImage(item.attachmentPath, item.imageMime ?? null);
      if (!loaded.ok) {
        requestImage.set(id, { note: loaded.reason });
        continue;
      }
      images.push(loaded.image);
      const label = t("agentRuntime.pipeline.imageLabel", { n: images.length });
      labelOf.set(id, label);
      requestImage.set(id, { label });
    }
    const chain = await this.quoteChain(batch);
    if (!chain) return { images, requestImage, chain: null, chainBlock: null };
    const hopLabel = new Map<QuoteHop, string>();
    for (const hop of chain.hops) {
      if (!hop.image) continue;
      const loaded = await loadModelImage(hop.image.path, hop.image.mimetype);
      if (!loaded.ok) {
        hop.imageNote = t("agentRuntime.pipeline.notAttached", { reason: loaded.reason });
        continue;
      }
      images.push(loaded.image);
      hopLabel.set(hop, t("agentRuntime.pipeline.imageLabel", { n: images.length }));
    }
    let chainBlock: string | null = null;
    try {
      chainBlock = buildQuoteChainBlock(
        chain,
        now,
        (hop) => hopLabel.get(hop) ?? labelOf.get(hop.id) ?? null,
        (sessionId) => (quote?.targetSession === sessionId ? quote.targetName : null),
      );
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "quote chain block failed");
    }
    return { images, requestImage, chain, chainBlock };
  }

  /** The quote chain of the most recent message in the batch that quotes another, in the owner's own chat. */
  private async quoteChain(batch: readonly WorkItem[]): Promise<QuoteChain | null> {
    const self = this.deps.host.selfJid();
    const read = this.deps.host.getMessageContext;
    if (self === null || !read) return null;
    const quoting = [...batch]
      .reverse()
      .find((item) => item.candidate.quotedMessageId !== null && item.candidate.chatJid === self);
    if (!quoting) return null;
    const store = this.deps.store;
    const sources: QuoteChainSources = {
      selfJid: self,
      message: async (chat, id) => {
        try {
          const found = await read({ chat, messageId: id, before: 0, after: 0 });
          return found.find((m) => m.id === id) ?? null;
        } catch {
          return null;
        }
      },
      outbound: (chat, id) =>
        this.deps.conversation?.store.outbound(chat, id) ??
        (store.ledger.has(chat, id)
          ? {
              chatJid: chat,
              messageId: id,
              purpose: "other",
              runId: null,
              targetSession: null,
              runTainted: null,
            }
          : null),
      inboxRow: (chat, id) => store.inbox.get(chat, id),
      // The other parts of a split message, and the session that an owner utterance's turn touched.
      outboundSiblings: (chat, id, windowMs) =>
        this.deps.conversation?.store.outboundSiblings(chat, id, windowMs) ?? [],
      targetOfRun: (runId) => {
        const conversation = this.deps.conversation?.store;
        const sessionId = conversation?.singleTargetOfRun(runId) ?? null;
        if (!conversation || sessionId === null) return null;
        return { sessionId, name: conversation.targetNameOfRun(runId, sessionId) };
      },
      voiceText: (chat, id) => store.voiceTranscripts.get(chat, id)?.usedText ?? null,
      // An owner voice link with no text is transcribed on the spot (turn deadline); expired media becomes a notice.
      ensureVoiceText: async (chat, id) => {
        const got = await this.voice.ensure(chat, id, { timeoutMs: TURN_FILL_DEADLINE_MS });
        if (got.status === "ok") return { text: got.text };
        if (got.status === "media_unavailable") return { unavailable: true };
        return null;
      },
      downloadImage: async (chat, id) => {
        if (!this.deps.host.downloadMedia) return null;
        try {
          const got = await this.deps.host.downloadMedia({ chat, messageId: id });
          return { path: got.path, mimetype: got.mimetype };
        } catch (error) {
          this.deps.logger.warn({ err: errorMessage(error) }, "could not download a quoted image");
          return null;
        }
      },
    };
    try {
      return await walkQuoteChain(
        self,
        quoting.candidate.quotedMessageId as string,
        sources,
        new Set(batch.map((item) => item.candidate.messageId)),
      );
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "quote chain failed");
      return null;
    }
  }

  /** A session clearly named in the owner's text becomes the target before the run; a failure never breaks the turn. */
  private async noteOwnerNamed(runId: string): Promise<void> {
    try {
      await this.deps.conversation?.noteOwnerNamed(runId);
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "conversation owner-named note failed");
    }
  }

  /**
   * The assistant cannot run (usage limit, daily cap or hourly requests), but the owner asked to relay a message
   * to a session: the daemon delivers the owner's whole message, with no model, and returns the delivery notice;
   * `null` when no message in the batch asks for that.
   */
  private async relayWhileLimited(batch: readonly WorkItem[]): Promise<string | null> {
    const matchRelay = this.deps.ownerIntents?.matchRelay;
    if (!matchRelay) return null;
    for (const { candidate } of batch) {
      if (candidate.kind !== "text" || candidate.text === null || candidate.forwarded) continue;
      const relay = matchRelay({
        text: candidate.text,
        messageId: candidate.messageId,
        quotedMessageId: candidate.quotedMessageId,
        loose: true,
      });
      if (!relay) continue;
      try {
        return await relay();
      } catch (error) {
        this.deps.logger.error({ err: errorMessage(error) }, "assistant owner relay while limited failed");
        return null;
      }
    }
    return null;
  }

  /**
   * The question the assistant's last reply ended with, if it was under 15 minutes ago and the owner has not
   * written anything since. The text comes from the daemon's own message store.
   */
  private async pendingQuestion(now: number): Promise<{
    question: string;
    fromTaintedTurn: boolean;
    replyText: string;
    askedAt: number;
  } | null> {
    const conversation = this.deps.conversation;
    if (!conversation) return null;
    try {
      const reply = conversation.store.latestReply(now - PENDING_QUESTION_WINDOW_MS);
      if (!reply || conversation.store.ownerSpokeSince(reply.createdAt)) return null;
      const found = await this.deps.host.getMessageContext?.({
        chat: reply.chatJid,
        messageId: reply.messageId,
        before: 0,
        after: 0,
      });
      const text = found?.find((m) => m.id === reply.messageId)?.text ?? null;
      const question = text ? extractTrailingQuestion(text) : null;
      if (!question) return null;
      return {
        question,
        fromTaintedTurn: reply.runTainted !== false,
        replyText: text as string,
        askedAt: reply.createdAt,
      };
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "pending question read failed");
      return null;
    }
  }

  private async conversationState(now: number): Promise<string | null> {
    try {
      return (await this.deps.conversation?.block(now)) ?? null;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "conversation state block failed");
      return null;
    }
  }

  /** Fills in the missing transcripts in the `<owner_messages>` block; a failure never breaks the turn. */
  private async fillOwnerVoice(ttlHours: number, signal: AbortSignal): Promise<void> {
    try {
      await this.voice.fillRecent(Math.max(1, ttlHours) * 60 * 60 * 1000, signal);
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "voice transcript fill failed");
    }
  }

  private async panel(now: number): Promise<{ text: string } | null> {
    try {
      return (await this.deps.panelBlock?.({ now })) ?? null;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "subjects panel block failed");
      return null;
    }
  }

  private topics(now: number): { text: string; includesUnverified: boolean } | null {
    try {
      return this.deps.topicsBlock?.({ now }) ?? null;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "conversation topics block failed");
      return null;
    }
  }

  private ownerMessages(now: number, currentIds: readonly string[]): string | null {
    try {
      return this.deps.ownerMessagesBlock?.({ now, currentIds }) ?? null;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "owner messages block failed");
      return null;
    }
  }

  private async daemonState(): Promise<string | null> {
    try {
      return (await this.deps.daemonStateBlock?.()) ?? null;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "daemon state block failed");
      return null;
    }
  }

  private observe(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "run observer failed");
    }
  }

  /** Has the Claude session ever had a tainted run? Then every `--resume` of it starts tainted. */
  private isSessionTainted(sessionId: string): boolean {
    return this.deps.store.runs
      .list(SESSION_TAINT_LOOKBACK)
      .some((r) => r.claudeSessionId === sessionId && r.tainted);
  }

  /** The server marks the run as tainted (for example, when `wa_sessions_*` returned content). */
  markRunTainted(runId: string): void {
    this.taintedRuns.add(runId);
  }

  private onEvent(runId: string, event: ClaudeEvent): void {
    this.observe(() => this.deps.runObserver?.event(runId, event));
    if (event.type !== "tool_use" && event.type !== "tool_result") return;
    this.observe(() => this.traceTool(runId, event));
    const calls = this.toolsCalled.get(runId);
    if (calls) trackToolEvent(calls, event);
    if (event.type === "tool_use" && this.isTaintingTool(event.name)) this.taintedRuns.add(runId);
    this.emitToolEvent(runId, event);
  }

  /** Records only the tool name, outcome and duration in the run trace (never arguments or content). */
  private traceTool(runId: string, event: ClaudeEvent): void {
    const now = this.deps.clock.now();
    if (event.type === "tool_use") {
      if (this.toolStarts.size >= TOOL_START_CAP) this.toolStarts.clear();
      this.toolStarts.set(event.toolUseId, { runId, name: event.name, at: now });
      return;
    }
    if (event.type !== "tool_result") return;
    const started = this.toolStarts.get(event.toolUseId);
    if (!started || started.runId !== runId) return;
    this.toolStarts.delete(event.toolUseId);
    this.deps.store.runs.recordTool({
      runId,
      at: started.at,
      toolName: started.name,
      tier: null,
      decision: event.isError ? ToolOutcome.Error : ToolOutcome.Ok,
      target: null,
      summary: toolSummaryFromDuration(now - started.at),
    });
  }

  /** Any tool that can bring in third-party text taints the run (memory becomes "unverified"). */
  private recordLaunchError(): void {
    try {
      this.deps.diary?.record({ kind: "launch_error", at: this.deps.clock.now() });
    } catch {
      // The diary never brings down a run.
    }
  }

  private isTaintingTool(name: string): boolean {
    if (name.startsWith(PERMISSION_TOOL_PREFIX)) return false;
    // The account switcher returns the owner's own usage numbers and account ids, never third-party text.
    if (name.startsWith(CCA_TOOL_PREFIX)) return false;
    if (name.startsWith(WA_TOOL_PREFIX)) return !UNTAINTED_WA_TOOL.test(name.slice(WA_TOOL_PREFIX.length));
    return true;
  }

  /** Did the run prompt show a note or subject marked `unverified`? Unknown counts as yes (safe side). */
  sawUnverifiedContext(runId: string): boolean {
    if (this.unverifiedContextRuns.has(runId)) return true;
    return this.deps.store.runs.get(runId) === null;
  }

  /** Did the run read third-party content? Unknown counts as tainted (fails to the safe side). */
  isRunTainted(runId: string): boolean {
    if (this.taintedRuns.has(runId)) return true;
    return this.deps.store.runs.get(runId)?.tainted ?? true;
  }

  // ---- turn events (the panel chat) ------------------------------------------------------------

  /** Says something about a turn to the channel of its conversation; a channel that fails never breaks the turn. */
  private emitTurn(conversationId: ConversationId, event: TurnEvent): void {
    const channel = this.channels.get(conversationId);
    if (channel?.onTurnEvent === undefined) return;
    try {
      channel.onTurnEvent(event);
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error), kind: event.kind }, "turn event handler failed");
    }
  }

  /** Ends the turns of requests that never ran or never finished (cancelled, refused, crashed): none stays queued. */
  private failTurns(items: readonly WorkItem[], reason: TurnFailReason): void {
    for (const item of items) {
      if (item.web) {
        this.emitTurn(item.conversationId, { kind: "failed", turnId: item.web.turnId, reason });
      }
    }
  }

  /** Opens the turn events of a run that carries panel chat requests, and says it started. `null` when none does. */
  private beginTurn(
    runId: string,
    batch: readonly WorkItem[],
    conversationId: ConversationId,
  ): TurnTrack | null {
    const ids = batch.flatMap((item) => (item.web ? [item.web.turnId] : []));
    const primary = ids[0];
    if (primary === undefined) return null;
    const track: TurnTrack = {
      conversationId,
      primary,
      all: ids,
      startedAt: this.deps.clock.now(),
      offset: 0,
      toolStarts: new Map(),
    };
    this.turns.set(runId, track);
    for (const turnId of ids) {
      this.runOfWebTurn.set(turnId, runId);
      if (this.runOfWebTurn.size > WEB_TURN_MEMORY) {
        const oldest = this.runOfWebTurn.keys().next().value;
        if (oldest !== undefined) this.runOfWebTurn.delete(oldest);
      }
      this.emitTurn(conversationId, { kind: "started", turnId });
    }
    return track;
  }

  /** Partial text of the model: where it starts in the turn's text, and what was appended. */
  private onTextDelta(runId: string, text: string): void {
    const track = this.turns.get(runId);
    if (!track || text === "") return;
    const offset = track.offset;
    track.offset += text.length;
    this.emitTurn(track.conversationId, { kind: "delta", turnId: track.primary, offset, text });
  }

  /** A tool call as a step the owner sees: a readable label and the time it took, never the arguments or the result. */
  private emitToolEvent(runId: string, event: ClaudeEvent): void {
    const track = this.turns.get(runId);
    if (!track) return;
    if (event.type === "tool_use") {
      if (!isVisibleTool(event.name)) return;
      track.toolStarts.set(event.toolUseId, { at: this.deps.clock.now(), name: event.name });
      this.emitTurn(track.conversationId, {
        kind: "tool",
        turnId: track.primary,
        toolCallId: event.toolUseId,
        tool: event.name,
        phase: "started",
        label: toolLabelOf(event.name),
        ok: null,
        durationMs: null,
      });
      return;
    }
    if (event.type !== "tool_result") return;
    const started = track.toolStarts.get(event.toolUseId);
    if (started === undefined) return;
    track.toolStarts.delete(event.toolUseId);
    this.emitTurn(track.conversationId, {
      kind: "tool",
      turnId: track.primary,
      toolCallId: event.toolUseId,
      tool: started.name,
      phase: "finished",
      label: null,
      ok: !event.isError,
      durationMs: Math.max(0, this.deps.clock.now() - started.at),
    });
  }

  /** The end of a run's turns: finished, or failed with the reason the screen words. */
  private endTurn(runId: string, result: ClaudeRunResult, aborted: boolean): void {
    const track = this.turns.get(runId);
    if (!track) return;
    const durationMs = Math.max(0, this.deps.clock.now() - track.startedAt);
    for (const turnId of track.all) {
      if (result.ok) {
        this.emitTurn(track.conversationId, { kind: "finished", turnId, durationMs });
      } else {
        this.emitTurn(track.conversationId, {
          kind: "failed",
          turnId,
          reason: failReasonOf(result, aborted),
        });
      }
    }
  }

  /**
   * The quotes of every request of the batch, as the chat read them from its history: requests in order, each one's
   * quotes in the order the owner chose, a message quoted twice once (at its first place).
   */
  private webQuotesOf(batch: readonly WorkItem[]): QuotedText[] {
    const seen = new Set<string>();
    const quotes: QuotedText[] = [];
    for (const item of batch) {
      for (const quote of item.web?.quotes ?? []) {
        if (seen.has(quote.messageId)) continue;
        seen.add(quote.messageId);
        quotes.push(quote);
      }
    }
    return quotes;
  }

  /** The screen context of a batch: the latest subject, and the pending items of every request, once each. */
  private webContextOf(
    batch: readonly WorkItem[],
  ): WebContext & { ownerRequests: readonly OwnerRequestTurnRef[] } {
    let subjectId: string | null = null;
    const refs = new Map<string, ChatSendPendingRef>();
    const files = new Map<string, WebTurnFile>();
    const ownerRequests = new Map<string, OwnerRequestTurnRef>();
    for (const item of batch) {
      if (!item.web) continue;
      if (item.web.subjectId !== null) subjectId = item.web.subjectId;
      for (const ref of item.web.pendingRefs) refs.set(ref.eventId, ref);
      for (const file of item.web.files) files.set(file.id, file);
      if (item.web.ownerRequest) ownerRequests.set(item.web.ownerRequest.key, item.web.ownerRequest);
    }
    return {
      subjectId,
      pendingRefs: [...refs.values()],
      ownerRequests: [...ownerRequests.values()],
      files: [...files.values()],
    };
  }

  /**
   * The requests of the daemon the owner attached to the turn this run answers (only while it runs). The tool that cancels a
   * request for adjusting accepts no key but these: the binding comes from the request of the turn, never from words.
   */
  ownerRequestKeysOfRun(runId: string): readonly string[] {
    return this.ownerRequestsOfRun.get(runId) ?? [];
  }

  /** The panel chat turn a run belongs to, while it runs: for approvals and code requests that must reach the same chat. */
  webTurnOfRun(runId: string): { conversationId: ConversationId; turnId: string } | null {
    const track = this.turns.get(runId);
    return track ? { conversationId: track.conversationId, turnId: track.primary } : null;
  }

  /** What the chat shows about the queue: the turn running and the turns waiting, each with the turns ahead of it. */
  webQueue(): { running: string | null; waiting: { turnId: string; position: number }[] } {
    const run = this.currentRunId === null ? undefined : this.turns.get(this.currentRunId);
    const waiting = this.queue
      .waiting()
      .flatMap((item) =>
        item.web ? [{ turnId: item.web.turnId, position: this.queue.positionOf(item) ?? 0 }] : [],
      );
    return { running: run ? run.primary : null, waiting };
  }

  /**
   * Did the run that answered this web turn read third-party text? `null` when the turn is unknown (after a restart):
   * the caller treats that as tainted.
   */
  isTurnTainted(turnId: string): boolean | null {
    const runId = this.runOfWebTurn.get(turnId);
    return runId === undefined ? null : this.isRunTainted(runId);
  }

  /** The adapter of a channel, when one is registered (the panel chat's composition registers through the host port). */
  channelFor(id: ConversationId): ChannelAdapter | null {
    return this.channels.get(id);
  }

  /**
   * A copy, in the panel chat, of something that already went to the owner on WhatsApp outside any panel turn (a
   * session's report, the answer of a notice wake). Added next to the WhatsApp delivery, never instead of it; a panel
   * that is off or a failed copy changes nothing. `originSessionId` is the session whose report the message relays.
   */
  async mirrorToPanel(text: string, originSessionId?: string): Promise<boolean> {
    const channel = this.channels.get(ChannelId.Web);
    if (channel === null || text.trim() === "") return false;
    try {
      const receipt = await channel.deliver(outboundText(text, "reply", null));
      // The panel has no ledger row: the session the message relays is recorded here, so a later quote of it keeps its origin.
      if (originSessionId && receipt.messageId)
        this.deps.conversation?.store.setPanelOrigin(
          receipt.messageId,
          originSessionId,
          this.deps.clock.now(),
        );
      return true;
    } catch (error) {
      this.deps.logger.warn({ err: errorMessage(error) }, "could not copy a message to the panel chat");
      return false;
    }
  }

  /** Items waiting in the shared queue (the running turn is not counted). */
  queueDepth(): number {
    return this.queue.depth;
  }

  /** When every account that could answer is at its usage limit, the moment one is back; `null` when a turn could start. */
  usageWaitUntil(): number | null {
    const verdict = this.deps.limiter.check();
    return !verdict.ok && verdict.reason === "blocked" ? (verdict.retryAt ?? null) : null;
  }

  // ---- control (commands, routes, runtime) ----------------------------------------------------

  isPaused(): boolean {
    return this.deps.store.state.get().paused || (this.deps.pauseFileExists?.() ?? false);
  }

  pause(reason: string): void {
    this.deps.store.state.patch({ paused: true, pausedReason: reason, pausedAt: this.deps.clock.now() });
    this.cancelAll("pause");
  }

  async resume(source: "chat" | "cli"): Promise<void> {
    await this.deps.resumeGuard?.(source);
    this.deps.store.state.patch({
      paused: false,
      pausedReason: null,
      pausedAt: null,
      consecutiveFailures: 0,
    });
    // Requests parked for the usage limit were not resumed while paused.
    this.deps.usageWait?.poke();
  }

  /** Cancels the current run, the preparation (transcription) and the pending items. */
  private cancelAll(reason: "user" | "pause"): { cancelledRun: boolean; dropped: number } {
    for (const controller of this.preparing) controller.abort();
    for (const controller of this.detachedControllers) controller.abort();
    const runId = this.currentRunId;
    const { cancelledRun, dropped } = this.queue.cancelAll();
    const heldDropped = this.dropHeld("cancelled");
    if (runId) this.deps.approvals?.cancelRun(runId, reason === "pause" ? "paused" : "cancelled");
    for (const item of dropped) {
      this.finishRow(item.candidate, "cancelled", null);
      item.settle();
    }
    this.failTurns(dropped, "cancelled");
    return { cancelledRun, dropped: dropped.length + heldDropped };
  }

  /** What `/cancel` does, from the chat or a command: the delegations and code request too, then the turn and the queue. */
  async cancelFromOwner(): Promise<{ cancelledRun: boolean; dropped: number }> {
    return this.cancelNow();
  }

  /** The same, finished before it returns (the chat answers its request with the outcome). */
  cancelNow(): { cancelledRun: boolean; dropped: number } {
    try {
      this.deps.onCancel?.();
    } catch (error) {
      this.deps.logger.error({ err: errorMessage(error) }, "cancel hook failed");
    }
    return this.cancelAll("user");
  }

  /**
   * Stop in the panel chat, or `/cancel` typed there: cancels only the turns of that conversation (the one running, if it
   * is of the conversation, and the ones waiting). A turn of another channel keeps running and keeps its place. The
   * cancel hook (delegations and code requests) runs only when something of this conversation was in flight.
   */
  cancelConversation(conversationId: ConversationId): { cancelledRun: boolean; dropped: number } {
    const runId = this.currentRunId;
    const { cancelledRun, dropped } = this.queue.cancelGroup(conversationId);
    if (cancelledRun || dropped.length > 0) {
      try {
        this.deps.onCancel?.();
      } catch (error) {
        this.deps.logger.error({ err: errorMessage(error) }, "cancel hook failed");
      }
    }
    if (cancelledRun && runId) this.deps.approvals?.cancelRun(runId, "cancelled");
    for (const item of dropped) {
      this.finishRow(item.candidate, "cancelled", null);
      item.settle();
    }
    this.failTurns(dropped, "cancelled");
    return { cancelledRun, dropped: dropped.length };
  }

  /** `wa agent kill`: cancels everything and leaves the agent paused. */
  kill(): { cancelledRuns: number } {
    const wasRunning = this.currentRunId !== null;
    this.pause(t("agentRuntime.pipeline.killedFromCli"));
    return { cancelledRuns: wasRunning ? 1 : 0 };
  }

  /** `/new`: the next request of the conversation starts a fresh session (the other conversations are not touched). */
  newSession(conversationId: ConversationId = ChannelId.WhatsApp): void {
    this.sessions.reset(conversationId);
  }

  /** Makes a channel known to the pipeline (the web adapter, once the channel is on). Returns what removes it. */
  registerChannel(adapter: ChannelAdapter): () => void {
    return this.channels.register(adapter);
  }

  /** Turns ahead of a request of this conversation if it were queued now, counting the running turn (`turn.queued`). */
  queuePositionFor(conversationId: ConversationId): number {
    return this.queue.positionIfEnqueued(conversationId);
  }

  status(): AgentStatus {
    const state = this.deps.store.state.get();
    return {
      enabled: true,
      paused: state.paused || (this.deps.pauseFileExists?.() ?? false),
      pausedReason:
        state.pausedReason ??
        (this.deps.pauseFileExists?.() ? t("agentRuntime.pipeline.pauseFilePresent") : null),
      runningRunId: this.currentRunId,
      queueDepth: this.queue.depth,
      lastSeq: state.lastSeq,
      consecutiveFailures: state.consecutiveFailures,
      pendingApprovals: this.deps.approvals?.listPending().length ?? 0,
      session: { id: state.claudeSessionId, turns: state.sessionTurns, startedAt: state.sessionStartedAt },
    };
  }

  private statusText(): string {
    const s = this.status();
    const usage = this.deps.limiter.usage();
    const limits = this.deps.config().limits;
    const state = s.paused
      ? s.pausedReason
        ? t("agentRuntime.pipeline.statePausedReason", { reason: oneLine(s.pausedReason, 80) })
        : t("agentRuntime.pipeline.statePaused")
      : s.runningRunId
        ? t("agentRuntime.pipeline.stateWorking")
        : t("agentRuntime.pipeline.stateIdle");
    const cap =
      limits.dailyBudgetUsd === null
        ? t("agentRuntime.pipeline.capNone")
        : t("agentRuntime.pipeline.capOf", { budget: limits.dailyBudgetUsd.toFixed(2) });
    return [
      t("agentRuntime.pipeline.stateLine", { state }),
      t("agentRuntime.pipeline.queueLine", { depth: s.queueDepth, approvals: s.pendingApprovals }),
      t("agentRuntime.pipeline.spendLine", {
        runs: usage.runsLastHour,
        runsLimit: limits.runsPerHour,
        spent: usage.spentUsd.toFixed(2),
        cap,
      }),
      t("agentRuntime.pipeline.sessionLine", { turns: s.session.turns, failures: s.consecutiveFailures }),
    ].join("\n");
  }

  private commandActions(c: InboundCandidate): CommandActions {
    const language = this.deps.language;
    return {
      pause: (reason) => this.pause(reason),
      resume: () => this.resume(c.source === "simulated" ? "cli" : "chat"),
      // A command typed in the panel chat cancels the chat's own turns; on WhatsApp it still cancels everything.
      cancel: () =>
        c.conversationId === ChannelId.WhatsApp
          ? this.cancelFromOwner()
          : Promise.resolve(this.cancelConversation(c.conversationId)),
      status: () => this.statusText(),
      retry: () => this.retry(),
      newSession: () => this.newSession(c.conversationId),
      ...(this.deps.usageProbe ? { usage: this.deps.usageProbe } : {}),
      ...(language ? { lang: (args: string) => runLangCommand(language, args) } : {}),
    };
  }

  // ---- retry and boot recovery ----------------------------------------------------------

  /** Requeues the last interrupted or failed request ONCE (never automatic). */
  async retry(): Promise<RetryOutcome> {
    const row = this.deps.store.inbox.latestByStatus(["interrupted", "failed"], 1)[0];
    if (!row) return "nothing";
    const cached = this.requestCache.get(row.messageId);
    let candidate = cached?.candidate ?? null;
    // Only the local audio of `simulate` is reused; the capture of an old call must not swallow replies.
    const options: IngestOptions = cached?.options.audioPath ? { audioPath: cached.options.audioPath } : {};
    if (!candidate && this.deps.host.getMessageContext && !row.messageId.startsWith("sim:")) {
      const found = await this.deps.host
        .getMessageContext({ chat: row.chatJid, messageId: row.messageId, before: 0, after: 0 })
        .catch(() => [] as Message[]);
      const message = found.find((m) => m.id === row.messageId);
      if (message) candidate = candidateFromMessage(message, row.source, this.deps.clock.now());
    }
    if (!candidate) return "unavailable";
    if (this.queue.depth >= this.deps.config().trigger.maxQueue) return "busy";
    this.deps.store.inbox.setStatus(row.messageId, "queued", { reason: null });
    const origin: RequestOrigin =
      candidate.kind === "voice" || candidate.kind === "audio"
        ? "voice"
        : candidate.kind === "image"
          ? "image"
          : "text";
    this.detach(this.prepare(candidate, origin, options, () => undefined));
    return "queued";
  }

  // ---- late owner messages ---------------------------------------------------

  /**
   * The owner's messages that arrived late and have not been processed yet (`skipped_stale` rows of the self chat),
   * read from the database, oldest first. Only what is already stored is used: never text from outside.
   */
  async loadLateCandidates(request: LateRecoveryRequest = {}): Promise<InboundCandidate[]> {
    const self = this.deps.host.selfJid();
    const read = this.deps.host.getMessageContext;
    if (self === null || !read) return [];
    const wanted = request.ids ? new Set(request.ids) : null;
    const rows = this.deps.store.inbox
      .latestByStatus(["skipped_stale"], LATE_LOOKUP_ROWS)
      .filter(
        (row) =>
          row.chatJid === self &&
          row.source === "phone" &&
          (wanted === null || wanted.has(row.messageId)) &&
          (request.since === undefined || row.msgTimestamp >= request.since),
      );
    const now = this.deps.clock.now();
    const found: InboundCandidate[] = [];
    for (const row of rows) {
      const messages = await read({ chat: row.chatJid, messageId: row.messageId, before: 0, after: 0 }).catch(
        () => [] as Message[],
      );
      const message = messages.find((m) => m.id === row.messageId);
      if (!message) {
        this.deps.logger.warn({ event: "late_message_unreadable" }, "a late message could not be read back");
        continue;
      }
      found.push(candidateFromMessage(message, row.source, now));
    }
    return found.sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Splits what the assistant may run from what is only listed. Everything is decided by STRUCTURE (outbound ledger,
   * kind, closed text shapes and the approval grammar, quote of a daemon output, age, cap), never by words: the
   * owner's text is only read by whoever is entitled to understand it (the model, during the turn).
   */
  classifyLate(
    candidates: readonly InboundCandidate[],
    now: number,
  ): { runnable: InboundCandidate[]; skipped: LateSkip[] } {
    const self = this.deps.host.selfJid();
    const skipped: LateSkip[] = [];
    const eligible: InboundCandidate[] = [];
    const skip = (candidate: InboundCandidate, reason: LateSkipReason) => skipped.push({ candidate, reason });
    for (const c of [...candidates].sort((a, b) => a.timestamp - b.timestamp)) {
      if (
        !c.fromMe ||
        c.chatJid !== self ||
        c.forwarded ||
        this.deps.store.ledger.has(c.chatJid, c.messageId)
      ) {
        skip(c, LateSkipReason.NotOwnerRequest);
      } else if (now - c.timestamp > LATE_MAX_AGE_MS) {
        skip(c, LateSkipReason.TooOld);
      } else if (this.isLoneOwnerCode(c)) {
        skip(c, LateSkipReason.LoneCode);
      } else if (this.commands.plan(c) !== null) {
        skip(c, LateSkipReason.Command);
      } else if (this.isCardReply(c)) {
        skip(c, LateSkipReason.CardReply);
      } else if (this.isUnsupportedLate(c)) {
        skip(c, LateSkipReason.Unsupported);
      } else {
        eligible.push(c);
      }
    }
    // Cap: the most recent ones stay; the oldest are only listed.
    const over = Math.max(0, eligible.length - LATE_MAX_MESSAGES);
    for (const c of eligible.slice(0, over)) skip(c, LateSkipReason.OverLimit);
    return { runnable: eligible.slice(over), skipped };
  }

  /** Unsupported kind, audio too large or empty message (pause and the master switch being off do not count: nothing is lost). */
  private isUnsupportedLate(c: InboundCandidate): boolean {
    const decision = this.deps.policy.decideEligible(c);
    return (
      !decision.trigger &&
      (decision.reason === "unsupported_kind" ||
        decision.reason === "too_large" ||
        decision.reason === "empty")
    );
  }

  /** Reply to a card, gate or code request: an option digit, or a quote of a daemon output that is not an assistant reply. */
  private isCardReply(c: InboundCandidate): boolean {
    if (c.kind === "text" && c.text !== null) {
      const text = c.text.trim();
      // Closed formats: the option digit of a card (like the resend card's) and the approval grammar.
      if (LATE_OPTION_DIGIT.test(text) || parseApprovalReply(text) !== null) return true;
    }
    if (c.quotedMessageId === null) return false;
    const quoted = this.deps.store.outbound.get(c.chatJid, c.quotedMessageId);
    return quoted !== null && quoted.purpose !== "reply";
  }

  /**
   * Runs ONE recovery turn with the owner's late messages (text, transcribed voice, image, as in a normal turn),
   * marked with the local time and the fact that they "arrived late". The assistant acts as if they were new and
   * reports what it did and what it left undone. A message excluded by structure only appears as "I did not run
   * it because...".
   */
  async recoverLate(request: LateRecoveryRequest = {}): Promise<LateRecoveryReport> {
    const candidates = await this.loadLateCandidates(request);
    if (candidates.length === 0) return { ran: 0, skipped: [] };
    const now = this.deps.clock.now();
    const { runnable, skipped } = this.classifyLate(candidates, now);
    for (const entry of skipped) this.markLateSkipped(entry);
    if (skipped.length > 0) await this.announce(lateSkippedNotice(skipped, now), "notice", null);
    if (runnable.length === 0) return { ran: 0, skipped };
    if (this.stopping || this.isPaused()) {
      // Nothing runs: the messages stay `skipped_stale` (kept) for `catch-up` to resume.
      await this.digestStale(runnable.length, now - (runnable[0]?.timestamp ?? now));
      return { ran: 0, skipped };
    }
    const items: WorkItem[] = [];
    for (const c of runnable) {
      const decision = this.deps.policy.decideEligible(c);
      if (!decision.trigger) continue;
      this.deps.store.inbox.setStatus(c.messageId, "queued", { reason: null });
      await this.prepare(
        c,
        decision.origin,
        {
          collect: (item) => {
            item.late = true;
            if (request.choose) item.lateChoose = true;
            items.push(item);
          },
        },
        () => undefined,
      );
    }
    if (items.length === 0) return { ran: 0, skipped };
    this.queue.enqueueMany(items);
    return { ran: items.length, skipped };
  }

  /**
   * (`assistant.lateMessages = "ask"`): runs nothing. Lists the late messages with the local time, what was left out
   * and why, and opens the card "1 run all, 2 choose, 3 discard". `discardLate` and `recoverLate` apply the owner's
   * answer.
   */
  async offerLate(request: LateRecoveryRequest = {}): Promise<LateRecoveryReport> {
    const candidates = await this.loadLateCandidates(request);
    if (candidates.length === 0) return { ran: 0, skipped: [] };
    const now = this.deps.clock.now();
    const { runnable, skipped } = this.classifyLate(candidates, now);
    for (const entry of skipped) this.markLateSkipped(entry);
    if (runnable.length === 0) {
      if (skipped.length > 0) await this.announce(lateSkippedNotice(skipped, now), "notice", null);
      return { ran: 0, skipped };
    }
    const cards = this.deps.lateCards;
    const lines = runnable.map((c) =>
      t("agentRuntime.pipeline.lateRunnableItem", { line: lateLine(c, now, true) }),
    );
    const tail = cards ? t("agentRuntime.pipeline.lateAskTail") : t("agentRuntime.pipeline.lateKeptTail");
    const skippedPart = skipped.length > 0 ? `\n\n${lateSkippedNotice(skipped, now)}` : "";
    cards?.open(runnable.map((c) => c.messageId));
    await this.announce(
      [t("agentRuntime.pipeline.lateArrived", { count: runnable.length }), ...lines, "", tail].join("\n") +
        skippedPart,
      "notice",
      null,
    );
    return { ran: 0, skipped };
  }

  /** The owner discarded the late messages (option 3): they are no longer offered or eligible to be replayed. */
  discardLate(ids: readonly string[]): number {
    const self = this.deps.host.selfJid();
    let count = 0;
    for (const id of ids) {
      const row = self === null ? null : this.deps.store.inbox.get(self, id);
      if (row?.status !== "skipped_stale") continue;
      this.deps.store.inbox.setStatus(id, "skipped_policy", { reason: "command_handled" });
      count += 1;
    }
    return count;
  }

  /** Notice to the owner through the boot notice queue (retries if sending fails). */
  async announceOwner(text: string): Promise<void> {
    await this.announce(text, "notice", null);
  }

  /** A late message that does not go to the model is no longer offered again (the old ones and those over the cap stay stored). */
  private markLateSkipped(entry: LateSkip): void {
    const { candidate, reason } = entry;
    if (reason === LateSkipReason.TooOld || reason === LateSkipReason.OverLimit) return;
    if (reason === LateSkipReason.Unsupported) {
      this.finishRow(candidate, "skipped_policy", "unsupported_kind");
      return;
    }
    this.finishRow(candidate, "done", "command_handled");
  }

  /**
   * Boot: sweeps what was in progress (`interrupted`, no rerun) and schedules ONE notice to the owner as soon
   * as the connection allows.
   */
  async recoverOnBoot(): Promise<{ interrupted: number }> {
    if (this.deps.bootApprovalSweep) {
      await this.deps
        .bootApprovalSweep()
        .catch((error) => this.deps.logger.error({ err: errorMessage(error) }, "approval boot sweep failed"));
    }
    const sweep = this.deps.store.sweepBoot();
    const last = sweep.inbox[sweep.inbox.length - 1];
    if (last) {
      let snippet = "";
      if (this.deps.host.getMessageContext && !last.messageId.startsWith("sim:")) {
        const found = await this.deps.host
          .getMessageContext({ chat: last.chatJid, messageId: last.messageId, before: 0, after: 0 })
          .catch(() => [] as Message[]);
        const text = found.find((m) => m.id === last.messageId)?.text;
        if (text) snippet = ` '${oneLine(text, 60)}'`;
      }
      const many =
        sweep.inbox.length > 1 ? t("agentRuntime.pipeline.restartMany", { count: sweep.inbox.length }) : "";
      this.bootNotices.push({
        text: t("agentRuntime.pipeline.restartInterrupted", { many, snippet }),
        purpose: "notice",
        runId: null,
      });
      await this.flushBootNotices(0);
    }
    return { interrupted: sweep.inbox.length };
  }

  /** Delivers through the boot notice queue (with no connection or on failure, it retries). */
  private async announce(text: string, purpose: SpokenPurpose, runId: string | null): Promise<void> {
    this.bootNotices.push({ text, purpose, runId });
    await this.flushBootNotices(0);
  }

  /** Sends the boot notices; with no connection (or on failure), retries in 30 s, at most 20 times. */
  private async flushBootNotices(attempt: number): Promise<void> {
    if (this.stopping || this.bootNotices.length === 0 || this.flushingNotices) return;
    this.flushingNotices = true;
    this.cancelBootRetry?.();
    this.cancelBootRetry = null;
    let sent = false;
    try {
      const entry = this.bootNotices[0];
      sent =
        entry !== undefined &&
        this.deps.host.selfJid() !== null &&
        (await this.say(entry.text, entry.purpose, entry.runId));
      if (sent) this.bootNotices.shift();
    } finally {
      this.flushingNotices = false;
    }
    if (sent) return this.flushBootNotices(0);
    if (attempt + 1 >= BOOT_NOTICE_MAX_TRIES) return;
    this.cancelBootRetry = this.deps.clock.setTimer(() => {
      void this.flushBootNotices(attempt + 1);
    }, BOOT_NOTICE_RETRY_MS);
  }

  // ---- output --------------------------------------------------------------------------------

  /**
   * Replies to the owner through the channel of the conversation; a send failure is logged and never brings down the
   * pipeline. `true` = delivered (or captured).
   */
  private async say(
    text: string,
    purpose: SpokenPurpose,
    runId: string | null,
    to: OutputTarget = {},
    sourceMessageId?: string,
  ): Promise<boolean> {
    const conversationId = to.conversationId ?? ChannelId.WhatsApp;
    // A message of the panel chat belongs to the turn that the screen knows, not to the internal run.
    const turnId = (runId === null ? null : this.turns.get(runId)?.primary) ?? runId;
    const channel: ChannelAdapter | null = to.capture
      ? new CaptureAdapter(to.capture, this.deps.clock)
      : this.channels.get(conversationId);
    if (channel === null) {
      this.deps.logger.error({ purpose, conversationId }, "no channel to reply to the owner on");
      return false;
    }
    try {
      const item = outboundText(text, purpose, turnId, sourceMessageId, to.noticeCode);
      if (item.kind === "text" && to.quoteMessageId) {
        item.replyTo = { conversationId, messageId: to.quoteMessageId };
      }
      await channel.deliver(item);
      return true;
    } catch (error) {
      this.deps.logger.error({ err: errorMessage(error), purpose }, "could not reply to the owner");
      return false;
    }
  }

  /**
   * Reply for a group of items: if every item is from `simulate` with a capture, nothing goes to the chat; if there
   * is a real item, it goes to the chat (and the captured ones get a copy).
   */
  private async sayBatch(
    text: string,
    purpose: SpokenPurpose,
    runId: string | null,
    captures: (string[] | undefined)[],
    size: number,
    conversationId: ConversationId,
    noticeCode?: string,
    quoteMessageId?: string,
  ): Promise<void> {
    const present = captures.filter((c): c is string[] => c !== undefined);
    for (const capture of present) await this.say(text, purpose, runId, { capture });
    if (present.length === size) return;
    await this.say(text, purpose, runId, {
      conversationId,
      ...(noticeCode ? { noticeCode } : {}),
      ...(quoteMessageId ? { quoteMessageId } : {}),
    });
  }

  /**
   * The message a WhatsApp reply of this batch quotes: the first one the batch answers, when the owner sent a newer
   * one meanwhile. `undefined` for the panel chat (it decides by itself), a capture, a recovery batch or a reply that
   * would sit right under his last message.
   */
  private quoteTargetOf(batch: readonly WorkItem[], conversationId: ConversationId): string | undefined {
    if (conversationId !== ChannelId.WhatsApp) return undefined;
    const first = batch[0];
    if (first === undefined || first.capture !== undefined || batch.every((item) => item.late === true)) {
      return undefined;
    }
    const newest = Math.max(...batch.map((item) => item.candidate.seq));
    return this.latestOwnerSeq > newest ? first.candidate.messageId : undefined;
  }

  /** Where the replies of a queued request go. */
  private targetOf(item: WorkItem): OutputTarget {
    return { conversationId: item.conversationId, ...(item.capture ? { capture: item.capture } : {}) };
  }

  // ---- helpers ---------------------------------------------------------------------------

  private rowFor(
    c: InboundCandidate,
    now: number,
    status: InboxRow["status"],
    reason: IgnoreReason | null,
  ): InboxRow {
    return {
      messageId: c.messageId,
      chatJid: c.chatJid,
      seq: c.seq,
      source: c.source,
      kind: c.kind,
      msgTimestamp: c.timestamp,
      receivedAt: c.receivedAt || now,
      status,
      reason,
      runId: null,
      textLen: c.text === null ? null : c.text.length,
    };
  }

  /**
   * Parks the owner's requests of the batch (`skipped_stale` with reason `usage_wait`, so a restart keeps them) and
   * hands their ids to the resumer. Only requests the late-recovery path can read back are parked: all of them from
   * the owner's phone in the self chat.
   */
  private parkOwnerBatch(batch: readonly WorkItem[], retryAt: number | undefined, runId?: string): boolean {
    const port = this.deps.usageWait;
    const self = this.deps.host.selfJid();
    if (!port || self === null || !this.deps.host.getMessageContext || batch.length === 0) return false;
    const parkable = batch.every(
      ({ candidate: c }) => c.source === "phone" && c.fromMe && c.chatJid === self,
    );
    if (!parkable) return false;
    for (const { candidate } of batch) {
      this.deps.store.inbox.setStatus(candidate.messageId, "skipped_stale", {
        reason: "usage_wait",
        ...(runId ? { runId } : {}),
      });
    }
    port.park(
      batch.map((item) => item.candidate.messageId),
      retryAt,
    );
    return true;
  }

  private finishRow(c: InboundCandidate, status: InboxRow["status"], reason: IgnoreReason | null): void {
    this.deps.store.inbox.setStatus(c.messageId, status, { reason });
  }

  private rememberForwarded(c: InboundCandidate): void {
    if (c.text === null || c.text.trim() === "") return;
    this.forwarded.push({
      messageId: c.messageId,
      at: c.timestamp,
      // Truncation carries an explicit marker, never silent.
      text: clipWithMarker(c.text, MAX_FORWARDED_CHARS, t("agentRuntime.pipeline.forwardedReadRest")),
    });
    while (this.forwarded.length > MAX_FORWARDED_CONTEXT) this.forwarded.shift();
  }

  /** Forwarded context that is still valid; it is consumed by the turn that receives it. */
  private takeForwarded(now: number): ForwardedContext[] {
    const fresh = this.forwarded.filter((f) => now - f.at <= FORWARDED_CONTEXT_TTL_MS);
    this.forwarded.length = 0;
    return fresh.map(({ text, at }) => ({ text, at }));
  }

  private detach(promise: Promise<unknown>): void {
    const tracked = promise.catch((error) => {
      this.deps.logger.error({ err: errorMessage(error) }, "assistant background task failed");
    });
    this.detached.add(tracked);
    void tracked.finally(() => this.detached.delete(tracked));
  }

  /** Waits for background work and the queue (for tests and for a clean shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.all([...this.detached]);
      await this.queue.whenIdle();
      if (this.detached.size === 0 && this.queue.depth === 0 && !this.queue.running) return;
    }
  }

  /** Shutdown: aborts everything; `running` rows are left for the boot sweep to notify the owner. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.voice.stop();
    this.cancelBootRetry?.();
    this.cancelBootRetry = null;
    for (const controller of this.preparing) controller.abort();
    const runId = this.currentRunId;
    if (runId) this.deps.approvals?.cancelRun(runId, "daemon stopping");
    this.dropHeld("interrupted");
    this.queue.dispose();
    await this.idle();
    this.whatsapp.dispose();
  }
}

/** Why a run did not finish, in the few words the screen knows. */
function failReasonOf(result: ClaudeRunResult, aborted: boolean): TurnFailReason {
  if (aborted) return "cancelled";
  switch (result.failure) {
    case "timeout":
    case "idle_timeout":
      return "timeout";
    case "usage_limit":
      return "limit";
    default:
      return "error";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof WaError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
