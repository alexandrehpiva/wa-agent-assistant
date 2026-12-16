/**
 * Shared ports and types of the assistant. This file is the contract between the modules: modules consume
 * these interfaces by constructor injection and never import `src/driver` or `src/store`.
 */
import type { z } from "zod";
import type { Locale } from "../i18n/locales.js";
import type { MediaKind, WaApi } from "./api.js";
import type { ConversationId } from "./channel-ports.js";
import type { ActorKind, MediaInfo, Message, MessageKind } from "./types.js";

export type { ActorKind } from "./types.js";

// ---- identity and origin -----------------------------------------------------

/**
 * Where the candidate came from: a real phone message, an injection by `wa agent simulate`, or a message the owner typed
 * in the panel chat (`web`).
 */
export type TriggerSource = "phone" | "simulated" | "web";
export type RequestOrigin = "text" | "voice" | "image" | "document";

// ---- clock -----------------------------------------------------------------

/**
 * Injectable clock for coalescing windows, approval TTL and request age.
 * `setTimer` returns the function that cancels the timer.
 */
export interface Clock {
  now(): number;
  setTimer(fn: () => void, delayMs: number): () => void;
}

/** Real clock (uses `Date.now` and `setTimeout`, with `unref` so it does not hold the process). */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, delayMs) => {
    const handle = setTimeout(fn, delayMs);
    handle.unref();
    return () => clearTimeout(handle);
  },
};

// ---- input -----------------------------------------------------------------

export interface InboundCandidate {
  messageId: string;
  /** Canonical JID. */
  chatJid: string;
  /** `seq` from the Store. */
  seq: number;
  /** Epoch ms of the message. */
  timestamp: number;
  /** Epoch ms at which the daemon received it. */
  receivedAt: number;
  fromMe: boolean;
  kind: MessageKind;
  text: string | null;
  /** Forwarded message (`Message.forwarded`). */
  forwarded: boolean;
  quotedMessageId: string | null;
  media: MediaInfo | null;
  source: TriggerSource;
  /** The conversation the message belongs to: `whatsapp` for everything that comes from the phone or `simulate`, `web` for the chat. */
  conversationId: ConversationId;
}

export type TriggerDecision =
  | { trigger: true; origin: RequestOrigin }
  | { trigger: false; reason: IgnoreReason };

export type IgnoreReason =
  | "not_from_me"
  | "not_self_chat"
  | "own_reply"
  | "daemon_sent"
  | "signature_prefix"
  | "forwarded"
  | "duplicate"
  | "stale"
  | "paused"
  | "disabled"
  | "unsupported_kind"
  | "too_large"
  | "empty"
  | "command_handled"
  /** A lone security code; the row ends up `done` but is never a forwardable owner utterance. */
  | "lone_code"
  | "rate_limited"
  /**
   * The owner's request is parked (`skipped_stale` row) because every account is at its usage limit; the
   * `UsageWaitResumer` runs it again when one comes back. Still the owner's speech.
   */
  | "usage_wait";

export interface TriggerPolicy {
  decide(c: InboundCandidate, now: number): TriggerDecision;
}

/**
 * Outbound ledger: what the daemon sent to the own chat. Consulted BEFORE any trigger.
 * `register` is idempotent by (chatJid, messageId); the first registered purpose wins. So the `ReplySender` can
 * register with the correct purpose and the `WaService` hook can register again with no effect.
 */
export interface OutboundLedger {
  /** Called BEFORE sending, with the pre-assigned id (echo race). */
  register(entry: {
    messageId: string;
    chatJid: string;
    purpose: LedgerPurpose;
    runId: string | null;
    /**
     * Owner message the output originated from: for the transcript echo (`transcript_echo`), the transcribed voice
     * note. All parts of a split echo carry the same id, which links the parts to each other and to the voice note.
     */
    sourceMessageId?: string | null;
  }): void;
  has(chatJid: string, messageId: string): boolean;
  prune(olderThanMs: number): number;
}
export type LedgerPurpose =
  | "reply"
  | "approval_request"
  | "notice"
  | "transcript_echo"
  | "cli_send"
  | "mcp_send"
  /** Assistant voice note in the own chat (the echo never becomes a request nor is transcribed). */
  | "voice_reply"
  | "other";

/** One outbound ledger row read back (a lookup, never a trigger decision). */
export interface OutboundEntry {
  chatJid: string;
  messageId: string;
  /** Recorded purpose (free text in the database; the known ones are in `LedgerPurpose`). */
  purpose: string;
  runId: string | null;
  /** Epoch ms of the record (before sending). */
  createdAt: number;
}

/** Lookups of the outbound ledger (`agent_outbound`), read-only. */
export interface OutboundLookup {
  get(chatJid: string, messageId: string): OutboundEntry | null;
  /**
   * Outputs of the same run with the same purpose, ordered by `created_at` (ties by id). All parts of a split
   * reply are registered at the same instant, so ties are common: the right order of the parts comes from the
   * `(i/n)` marker in the text, which whoever joins the parts checks.
   */
  listByRun(chatJid: string, runId: string, purpose: string): OutboundEntry[];
}

/** Row of `agent_inbox` (without the message text, which lives in `db.sqlite`). */
export interface InboxRow {
  messageId: string;
  chatJid: string;
  seq: number;
  source: TriggerSource;
  kind: MessageKind;
  msgTimestamp: number;
  receivedAt: number;
  status: InboxStatus;
  reason: IgnoreReason | null;
  runId: string | null;
  textLen: number | null;
}

export interface InboxStore {
  /** INSERT OR IGNORE; returns false if it already existed (retry/duplicate). */
  begin(row: InboxRow): boolean;
  setStatus(messageId: string, status: InboxStatus, patch?: Partial<InboxRow>): void;
  cursor(): number;
  setCursor(seq: number): void;
  /** `running` becomes `interrupted` on startup. */
  sweepInterrupted(): InboxRow[];
}
export type InboxStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "skipped_stale"
  | "skipped_paused"
  | "skipped_policy";

// ---- runner ------------------------------------------------------------------

/**
 * Launch profile produced by `runner/launch-profile.ts` (pure functions): argv, the `--settings` object and the
 * already filtered child environment. The type is only the exchange format.
 */
export interface LaunchProfile {
  kind: "assistant" | "delegated" | "group";
  argv: readonly string[];
  settings: Record<string, unknown>;
  env: Record<string, string>;
  /**
   * Permission mode the profile was built with: `auto` (default) or `bypass` (only with the owner's release,
   * decided by `resolveLaunchMode`). Informational: `validateArgv` looks at the real argv.
   */
  launchMode?: "auto" | "bypass";
}

/** MCP server the runner writes to the 0600 `--mcp-config` (the token goes in `env`, never in argv). */
export interface RunServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ClaudeRunRequest {
  runId: string;
  /** Goes through stdin. */
  prompt: string;
  /** `--session-id` (new) or `--resume` (existing). */
  sessionId: string;
  resume: boolean;
  forkSession?: boolean;
  cwd: string;
  profile: LaunchProfile;
  /**
   * The child's `wa` MCP server. Optional: delegated runs NEVER receive `wa` (they cannot write to third
   * parties), so they simply omit the field (no fake placeholder).
   */
  mcpConfig?: {
    wa: { command: string; args: string[]; env: Record<string, string> };
    /** The account switcher (`cca mcp`), when installed: added to the assistant's servers, never required. */
    cca?: { command: string; args: string[]; env: Record<string, string> };
  };
  /**
   * The `wa-perm` server of this run (env with the run token and the delegated context). When absent, the
   * runner uses the fixed `permissionServer` from its options (runs of the assistant itself).
   */
  permissionServer?: { command: string; args: string[]; env: Record<string, string> };
  signal: AbortSignal;
  /** `maxBudgetUsd: null` = no `--max-budget-usd` (subscription use). */
  limits: { wallClockMs: number; idleMs: number; maxTurns: number; maxBudgetUsd: number | null };
  /** For taint tracking, tool auditing and "still working". */
  onEvent?: (e: ClaudeEvent) => void;
  /**
   * Receives the text of the answer while the model writes it. Giving it turns on partial messages in the `claude`
   * invocation (`--include-partial-messages`); a request without it keeps the flags it always had. When the backend
   * sends no partial text the callback is never called and the answer comes in whole blocks through `onEvent`.
   */
  onTextDelta?: (delta: TextDelta) => void;
  /** Called with the child's pid as soon as it is spawned (the per-session lock and cancellation follow that pid). */
  onSpawn?: (pid: number) => void;
  /** The `wa-notify` server of this run; goes into the 0600 `--mcp-config` as `wa-notify`. */
  notifyServer?: RunServerSpec;
  /**
   * Isolated browser server (`playwright` in `--mcp-config`). Only assembled when the profile is delegated and
   * allows its tools; never in the main assistant.
   */
  browserServer?: RunServerSpec;
  /** Tools added to the profile's `--allowedTools` (for example the notice tool of the delegated run). */
  extraAllowedTools?: readonly string[];
  /**
   * Group assistant browser: an MCP server over HTTP served by the daemon itself (`gbrowser` in the 0600
   * `--mcp-config`, with this run's token). Only valid in the `group` profile; the browser itself lives in the
   * daemon, not in the child.
   */
  groupBrowser?: { url: string; token: string };
  /**
   * Images the model SEES in this turn (the owner's, those of the quote chain), in base64. With any, the runner
   * sends the turn through `--input-format stream-json` (text and images in a single message), instead of plain
   * text on stdin.
   */
  images?: readonly ModelImage[];
  /**
   * Task class for the account queue. When absent, the router infers it: a delegated profile is `dev-session`, a
   * run with the `wa` server is `assistant-turn`, the rest is `aux-no-tools`.
   */
  taskClass?: TaskClass;
  /**
   * Urgency of the request for the account queue. `background` (the default when absent) puts at the end of the
   * queue an account reserved by another holder; `interactive` ignores the reservation. No caller marks
   * `interactive` today.
   */
  urgency?: TaskUrgency;
  /**
   * This is a turn of the assistant's main conversation. Only with it can the conversation change account: the new
   * account opens a new conversation with the `restartPrompt` prompt (context assembled by the daemon; the `claude`
   * history is never copied), and `onRestart` runs before that run.
   */
  mainConversation?: { restartPrompt: () => string; onRestart?: () => void };
  /** The turn this request belongs to (recoveries of the same turn pass the same object). */
  turn?: TurnAffinity;
}

/**
 * Classes the account queue serves (the configuration chooses which accounts serve each one). The dev session
 * stays out: it always runs on the `~/.claude` account and never switches.
 */
export const QUEUE_TASK_CLASSES = ["assistant-turn", "aux-no-tools"] as const;
export type QueueTaskClass = (typeof QUEUE_TASK_CLASSES)[number];
/** Urgency of a request (see `RunnerRequest.urgency`). */
export const TASK_URGENCIES = ["interactive", "background"] as const;
export type TaskUrgency = (typeof TASK_URGENCIES)[number];
/** Task classes the account queue distinguishes. */
export const TASK_CLASSES = [...QUEUE_TASK_CLASSES, "dev-session"] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

/**
 * What the queue keeps about a whole turn, shared by all its attempts and recoveries (the same object goes in each
 * request). After a tool has run, the rest of the turn stays on the account where it ran.
 */
export interface TurnAffinity {
  /** Identity of the account of the last attempt that got to run; `null` before the first one. */
  account: string | null;
  /** Some attempt of the turn already requested a tool (`tool_use`). */
  ranTools: boolean;
}

/** An account skipped before the one that answered, and why. `until` = end of the block (ms), when known. */
export interface BackendSkip {
  backendId: string;
  reason: "usage_limit" | "needs_login" | "unavailable";
  until: number | null;
  /**
   * Provider of the skipped entry when it is not a Claude account (name and how to log in), so the notice can say
   * what to do without guessing from the id.
   */
  provider?: { name: string; loginHint: string };
}

/**
 * Why the main conversation was answered by a different account than last time. `skipped`: accounts ahead in the
 * queue were blocked or logged out; `returned`: the preferred account came back to answering; `left_queue`: the
 * previous account left the queue (or no longer serves these requests).
 */
export type BackendSwitchReason = "skipped" | "returned" | "left_queue";

/** Whoever answered the main conversation is not whoever answered last time. */
export interface BackendSwitch {
  /** Account that answered the previous turn of the main conversation; `null` when none answered yet. */
  fromId: string | null;
  reason: BackendSwitchReason;
  skipped: BackendSkip[];
}

/** Image attached to the turn, in the shape of the API's `image` block (base64). */
export interface ModelImage {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  data: string;
}
export interface ClaudeRunResult {
  ok: boolean;
  /** `result.result`. */
  text: string;
  sessionId: string;
  numTurns: number;
  /**
   * `total_cost_usd` minus the session's previous total. Through the account router, the sum of all attempts of
   * the request, including those discarded on an account switch: it is what the daily budget counts.
   */
  costUsdDelta: number;
  /** Accumulated total of the session that answered (only its own: it is what the next resume subtracts). */
  costUsdTotal: number;
  permissionDenials: { toolName: string; toolUseId: string }[];
  /**
   * How full the context window of the session is after this turn, in percent. Absent when the runner could not tell
   * (the stream carried no usage or no window size); the rotation by context use stays inactive then.
   */
  contextPercent?: number;
  failure?:
    | "not_logged_in"
    | "usage_limit"
    | "timeout"
    | "idle_timeout"
    /**
     * `claude` did not open the conversation (no `system/init`) within the startup deadline. The model did not
     * run, so nothing was done and the daemon can retry on its own.
     */
    | "startup_timeout"
    /**
     * `system/init` showed a required MCP server (`wa`, `wa-perm`) without a connection. The runner ends the
     * process before the model answers without tools; nothing was done and the daemon can retry on its own.
     */
    | "tools_unavailable"
    | "max_turns"
    | "budget"
    | "killed"
    | "binary_missing"
    | "spawn_error"
    | "exit_nonzero"
    | "parse_error"
    | "api_error"
    /** Local HTTP provider unavailable (5xx, network); the queue may try the next backend. */
    | "backend_unavailable";
  usageLimitResetsAt?: number;
  /** Account (queue backend) that produced this result; absent when the runner does not go through the router. */
  backendId?: string;
  /** The main conversation restarted on this account (the previous one was on another account). */
  conversationRestarted?: boolean;
  /** The main conversation was answered by a different account than last time. */
  backendSwitch?: BackendSwitch;
  /**
   * Usage limit in a class with more than one account. The queue handles it (per-account block and the limiter
   * wait), not the circuit breaker; with a single account it counts in the breaker, as before the queue.
   */
  usageLimitQueued?: boolean;
  /** A configured last-resort entry was tried (or skipped) and could not answer; the failure notice says so. */
  lastResortSkipped?: BackendSkip;
}
export interface ClaudeRunner {
  run(req: ClaudeRunRequest): Promise<ClaudeRunResult>;
}
/**
 * A piece of the answer text, read from the partial messages of the stream. `text` is what was appended, `blockText` is
 * the whole text of that block so far, `blockIndex` the block inside the message and `messageIndex` which message of the
 * run it belongs to (a run that calls tools writes one message before and one after each call, and the last one is the
 * answer). Subagent output never reaches here.
 */
export interface TextDelta {
  messageIndex: number;
  blockIndex: number;
  text: string;
  blockText: string;
}

export type ClaudeEvent =
  | { type: "init"; sessionId: string; tools: string[]; mcpServers: { name: string; status: string }[] }
  | { type: "tool_use"; toolUseId: string; name: string; input: unknown }
  /** `content`: only for `WebSearch`/`WebFetch` without error, capped; other tools never carry it. */
  | { type: "tool_result"; toolUseId: string; isError: boolean; content?: string }
  | { type: "text"; text: string }
  | { type: "rate_limit"; status: string; resetsAt: number | null }
  | { type: "result"; raw: unknown };

// ---- reply ----------------------------------------------------------------

export interface ReplySender {
  /** Redacts, splits, records in the ledger and sends to the own chat. Never accepts another destination. */
  reply(input: {
    runId: string | null;
    text: string;
    purpose: LedgerPurpose;
    /** Owner message the output originated from (the echo carries the voice note); goes to the ledger on each part. */
    sourceMessageId?: string | null;
    /** Owner message the first part of the reply quotes (WhatsApp's reply bubble); absent means no quote. */
    quotedMessageId?: string | null;
  }): Promise<{ parts: number; redactions: number }>;
}

/**
 * Seam in `WaService`: the assistant's only send path.
 * `purpose` is optional (default `reply`) and only feeds the ledger; the destination is always the own chat.
 */
export interface SelfChatSender {
  /**
   * `outcome` distinguishes a real send from `dry_run` (nothing left). Whoever needs delivery (an approval
   * request) treats `dry_run` as a failure; absent is equivalent to `sent`.
   */
  sendSelfText(input: {
    text: string;
    messageId: string;
    purpose?: LedgerPurpose;
    /** A message of the own chat to quote; one the daemon does not have is left out, never a reason not to send. */
    quotedId?: string;
  }): Promise<{
    id: string;
    timestamp: number;
    outcome?: "sent" | "dry_run";
  }>;
  /**
   * Voice note to the own chat (fixed destination). Only accepts an `.ogg` inside the TTS temporary folder; a
   * pre-assigned id (`messageId`, or generated) is recorded in the outbound ledger BEFORE sending with `purpose`
   * (default `voice_reply`); `quotedId` quotes the source message. Optional so older test fakes are not forced to
   * implement it.
   */
  sendSelfVoice?(input: SelfVoiceInput): Promise<{
    id: string;
    timestamp: number;
    outcome?: "sent" | "dry_run";
  }>;
  /**
   * Image or document to the own chat (attachment of `wa notify`). Fixed destination; only a file from the state's
   * `outbox` folder; id recorded in the outbound ledger BEFORE sending (purpose `notice`). Optional for test fakes.
   */
  sendSelfMedia?(input: SelfMediaInput): Promise<{
    id: string;
    timestamp: number;
    outcome?: "sent" | "dry_run";
  }>;
  /**
   * Sends to the own chat the exact media of a group send, right before the card, so the owner sees what is going
   * out. File only from the private copies folder; forwarding only of a stored message. Pre-assigned id recorded in
   * the outbound ledger (purpose `notice`) BEFORE sending: the echo never becomes a request.
   */
  sendSelfGroupPreview?(input: { preview: GroupSendPreview; messageId: string }): Promise<{
    id: string;
    timestamp: number;
    outcome?: "sent" | "dry_run";
  }>;
  /** Canonical JID of the account itself (without device suffix) or null until it connects. */
  selfJid(): string | null;
}

/**
 * Name of the folder (inside the state directory) of the audio generated by TTS, the only one from which
 * `sendSelfVoice` accepts a file when no other is injected (`ServicePaths.ttsTmpDir`).
 */
export const TTS_TMP_DIRNAME = "tts-tmp";

/** Input of `SelfChatSender.sendSelfMedia`. */
export interface SelfMediaInput {
  /** Absolute path of a regular file inside `<stateDir>/outbox`. */
  path: string;
  kind: "image" | "document";
  caption?: string;
  /** Name shown to the owner (default: the file name). */
  fileName?: string;
  mimetype?: string;
  /** Pre-assigned id; absent = the service generates one. */
  messageId?: string;
  /** Purpose in the outbound ledger (default `notice`). */
  purpose?: LedgerPurpose;
}

/** Input of `SelfChatSender.sendSelfVoice`. */
export interface SelfVoiceInput {
  /** Absolute path of an `.ogg` (OGG/Opus) inside the TTS temporary folder. */
  path: string;
  /** Pre-assigned id; absent = the service generates one. */
  messageId?: string;
  /** Own-chat message the note quotes (the source of the spoken text). */
  quotedId?: string;
  /** Duration in seconds, computed by whoever generated the audio. */
  seconds?: number;
  /** Waveform: 1 to 64 values from 0 to 100. */
  waveform?: Uint8Array;
  /** Purpose in the outbound ledger (default `voice_reply`). */
  purpose?: LedgerPurpose;
}

/**
 * Text an own-chat message shows the owner, read from the database (never from the model): text, caption or the
 * stored transcript of the voice note. For an assistant reply split into parts, joins the parts.
 */
export type SelfMessageTextResult =
  | {
      ok: true;
      /** Text to speak (parts joined by a blank line, without the `(i/n)` marker). */
      text: string;
      /** Ids read, in text order (a single one when no parts were joined). */
      messageIds: string[];
      /** Where the text of the quoted message came from. */
      source: "text" | "transcript";
      /** It was an assistant reply with several parts joined. */
      joinedParts: boolean;
    }
  | { ok: false; reason: SelfMessageTextRefusal };

/**
 * `not_connected`: the account is not known yet; `not_self_chat`: the request named another chat; `not_found`: there
 * is no message with that id in the own chat (or it was deleted); `empty_text`: the message has no text or transcript.
 */
export type SelfMessageTextRefusal = "not_connected" | "not_self_chat" | "not_found" | "empty_text";

/** Port to read the text of an own-chat message (the TTS module receives it by injection). */
export interface SelfMessageTextReader {
  read(input: {
    messageId: string;
    /** Chat the request named, if it named one; different from the own chat = `not_self_chat`. */
    chatJid?: string;
    /** Joins the parts of the same assistant reply (default true). */
    wholeReply?: boolean;
  }): Promise<SelfMessageTextResult>;
}

// ---- approvals --------------------------------------------------------------

export type Tier = "T0" | "T1" | "T2" | "T3";
export interface ApprovalRequest {
  runId: string;
  toolUseId: string;
  toolName: string;
  input: unknown;
  context?: { delegatedSessionId?: string };
}
export type ApprovalDecision =
  | { behavior: "allow"; updatedInput: unknown }
  | { behavior: "deny"; message: string };

/** Row of `agent_approvals` (the code itself is never stored, only the hash). */
export interface ApprovalRecord {
  id: string;
  runId: string;
  toolUseId: string;
  toolName: string;
  inputHash: string;
  tier: Tier;
  summary: string;
  /** `orphaned`: the run died before the decision; the request stays answerable until the deadline. */
  status: "pending" | "approved" | "denied" | "expired" | "cancelled" | "orphaned";
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  requestMessageId: string | null;
  decidedByMessageId: string | null;
}

/**
 * What an approval of a chat conversation (not the WhatsApp one) goes through: asked, then resolved. The chat shows the
 * request as a card and answers it with a button; the service reports both ends here.
 */
export type ApprovalCardEvent =
  | {
      phase: "requested";
      approvalId: string;
      runId: string;
      conversationId: ConversationId;
      /** What will be done, as the daemon wrote it from the real input (redacted). */
      summary: string;
      /** Where the action goes (a person, a group), or `null` when it has no destination. */
      destination: string | null;
      expiresAt: number;
      /** The same warnings the WhatsApp card carries, as data (the chat words them itself). */
      thirdPartyContext: boolean;
      delegatedSession: boolean;
      strictRoute: boolean;
    }
  | {
      phase: "resolved";
      approvalId: string;
      runId: string;
      conversationId: ConversationId;
      /** `expired` also covers a request that ended with no decision (cancelled, or its run ended). */
      state: "approved" | "rejected" | "expired";
      /** Where the owner decided; `null` when nobody did (it expired or was cancelled) or the owner's terminal did. */
      via: "web" | "whatsapp" | null;
    };

/** How a decision by button ended. */
export type ApprovalButtonResult =
  | { outcome: "decided"; state: "approved" | "rejected" }
  | { outcome: "not_found" }
  | { outcome: "already_resolved"; state: "approved" | "rejected" | "expired" };

/**
 * What the daemon knows about an approval that waits on WhatsApp, for the panel's detail page. Everything comes from the
 * daemon's own record of the request (the real tool input, the resolved destination), never from what a model said.
 */
export interface OpenApprovalFacts {
  approvalId: string;
  toolName: string;
  /** The action as one sentence, built by the daemon from the real input (redacted, texts as JSON strings). */
  summary: string;
  /** The exact text of the input (`text`, `caption` or `question`), redacted; `null` when the input has none. */
  content: string | null;
  /** Where the action goes, as the card shows it (name and masked id), or `null`. */
  destination: string | null;
  /** The files the input names, by name and kind; the size is read by the caller from the path. */
  files: { name: string; kind: string; path: string }[];
  /** The run read third-party content. */
  tainted: boolean;
  /** The run is a delegated session. */
  delegatedSession: boolean;
  /** The redactor hid this many secrets from `content` and `summary`. */
  redactions: number;
  expiresAt: number;
}

/** How a decision from the panel ended; `not_open` covers a request that is decided, expired, cancelled or has no run. */
export type ApprovalPanelResult =
  | { outcome: "decided"; state: "approved" | "denied" }
  | { outcome: "not_open" };

export interface ApprovalService {
  /** Blocks until the decision or the expiry. */
  request(req: ApprovalRequest): Promise<ApprovalDecision>;
  /** Tries to match an own-chat text with a pending code. Called only by the command layer. */
  matchReply(input: {
    text: string;
    messageId: string;
    timestamp: number;
    forwarded?: boolean;
  }): ApprovalMatch;
  /** `/cancel`, `/pause`, end of the run. */
  cancelRun(runId: string, reason: string): void;
  listPending(): ApprovalRecord[];
  /**
   * Optional: the part that serves a chat conversation. A service without it asks every approval on WhatsApp.
   * Subscribes to the requests and resolutions of approvals whose run belongs to a chat conversation; returns what removes it.
   * While at least one subscriber exists, such a request goes to the chat and NOT to WhatsApp until `sendCardToWhatsApp`.
   */
  observeCards?(listener: (event: ApprovalCardEvent) => void): () => void;
  /**
   * Optional: the requests that wait for the owner on WhatsApp (not the ones a chat tab shows as a card): the id, one line
   * of what is asked (the summary the daemon wrote, no code) and the deadline. Includes the second confirmation asked
   * after a request had expired. The panel mirror reads it to notify the owner, who cannot be notified by WhatsApp.
   */
  openRequests?(): { id: string; label: string; expiresAt: number; revival: boolean }[];
  /**
   * Optional: the facts of a request that waits on WhatsApp (not a chat card), for the panel's detail page; `null` when it
   * is not pending.
   */
  describeOpen?(approvalId: string): OpenApprovalFacts | null;
  /**
   * Optional: the owner pressed Approve or Deny on the panel's page of a request that waits on WhatsApp. Same checks as an
   * answer typed on WhatsApp except the code (the panel's cookie is the proof): pending, tier T2, not expired, the run alive.
   */
  decideByPanel?(input: { approvalId: string; approve: boolean }): ApprovalPanelResult;
  /**
   * Optional: the owner is adjusting the request with the assistant. The request ends denied with a fixed instruction to
   * the requester (do not repeat it, do not act alone, wait for a new request), and a late `yes` on WhatsApp finds it used.
   */
  cancelForAdjust?(approvalId: string): "cancelled" | "not_open";
  /** Optional: the owner pressed Approve or Reject on the card of a chat approval. Never throws for a state it does not know. */
  decideByButton?(input: { approvalId: string; approve: boolean }): ApprovalButtonResult;
  /**
   * Optional: sends the card of a chat approval to the owner's WhatsApp too, with the same code, so he can answer there.
   * `false` when there was nothing to send (already decided or sent) or the send failed; the card stays answerable in the chat.
   */
  sendCardToWhatsApp?(approvalId: string): Promise<boolean>;
}
export type ApprovalMatch =
  | { matched: false }
  | {
      matched: true;
      outcome: "approved" | "denied" | "expired" | "unknown_code" | "already_used" | "wrong_run";
    };
export interface TierPolicy {
  /** Data, not code: `approvals/tiers.ts`. */
  tierOf(toolName: string, input: unknown): Tier;
  /** Reason for the hard refusal, or null. */
  hardDeny(toolName: string, input: unknown): string | null;
}

// ---- human gate (enforced by the daemon) ------------------------------------

export type GateAction =
  | "policy.update"
  | "alias.set"
  | "alias.remove"
  | "draft.confirm"
  | "logout"
  | "assistant.config.escalate"
  | "assistant.enable"
  | "memory.revert"
  | "admin.shutdown"
  | "admin.reload.escalation"
  | "install.change"
  | "unlock.grant"
  | "inbox.resend"
  | "inbox.open.update"
  | "assistant.groups.update"
  | "assistant.webChannel.update"
  | "assistant.settings.update"
  | "doctor.accept.update"
  | "group.browser.session"
  | "editor.quit.vscode"
  | "totp.setup"
  | "totp.reset";
export interface HumanPresencePort {
  confirm(req: {
    title: string;
    body: string;
    timeoutSec: number;
  }): Promise<"approved" | "denied" | "timeout" | "unavailable">;
}
export interface HumanGate {
  /** Throws `WaError("POLICY_DENIED")` if not approved. The dialog text is built here, never by the caller. */
  require(
    action: GateAction,
    details: Record<string, string | number | boolean>,
    claimedActor: ActorKind | "unknown",
  ): Promise<void>;
}

// ---- audio -------------------------------------------------------------------

export interface AudioConverter {
  toWav16kMono(inputPath: string, outDir: string, signal: AbortSignal): Promise<string>;
}
export interface TranscriberResult {
  text: string;
  language: string | null;
  /** Audio duration (the pipeline swaps it for the original WAV duration when it can read the header). */
  durationMs: number;
  /** Who actually transcribed, when it differs from `name` (fallback). */
  transcriber?: string;
}

export interface Transcriber {
  readonly name: string;
  transcribe(
    wavPath: string,
    opts: {
      language: string | "auto";
      signal: AbortSignal;
      /** Initial prompt (vocabulary) for transcribers that accept it; the others ignore it. */
      prompt?: string;
    },
  ): Promise<TranscriberResult>;
  available(): Promise<{ ok: boolean; detail: string }>;
}

// ---- memory -----------------------------------------------------------------

export type MemorySource = "owner_cli" | "owner_chat" | "assistant" | "import";
/**
 * Entry kind. `note` = a fact or preference (data); `directive` = a durable rule of how the assistant works,
 * recorded from the owner's own words (a warning, a complaint, "always/never"), injected in every turn as a
 * standing instruction from the owner.
 */
export const MemoryKind = { Note: "note", Directive: "directive" } as const;
export type MemoryKind = (typeof MemoryKind)[keyof typeof MemoryKind];
export const MEMORY_KINDS = [MemoryKind.Note, MemoryKind.Directive] as const;
export interface MemoryEntry {
  id: string;
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  source: MemorySource;
  /** True if created by a "tainted" run. */
  unverified: boolean;
  status: "active" | "archived";
  createdAt: number;
  updatedAt: number;
  version: number;
  /** Absent = `note` (entries and fixtures from before the kind existed). */
  kind?: MemoryKind;
  /**
   * For a directive recorded by the assistant: the owner's literal words that originated it, read by the daemon
   * from the record itself (never from the model). `null` when the owner recorded it through the CLI.
   */
  ownerWords?: string | null;
}
export interface MemoryStore {
  list(q?: { tag?: string; status?: "active" | "archived"; limit?: number }): MemoryEntry[];
  get(id: string): MemoryEntry | null;
  search(query: string, limit: number): MemoryEntry[];
  add(
    input: { title: string; body: string; tags?: string[]; pinned?: boolean },
    by: { source: MemorySource; runId?: string; unverified?: boolean },
  ): MemoryEntry;
  update(
    id: string,
    patch: Partial<Pick<MemoryEntry, "title" | "body" | "tags" | "pinned">>,
    by: { source: MemorySource; runId?: string },
  ): MemoryEntry;
  /** Soft delete (30 days) and purge. */
  archive(id: string, by: { source: MemorySource }): void;
  history(id: string): { version: number; body: string; at: number; by: MemorySource }[];
  revert(id: string, version: number, by: { source: MemorySource }): MemoryEntry;
}
export interface MemoryInjector {
  /** Block for the user turn (not for the system prompt). Budget in characters. */
  build(
    request: string,
    opts: {
      budgetChars: number;
      alreadySentHash?: string;
      /** Only verified notes (without those written by a run that read third-party content). */
      verifiedOnly?: boolean;
    },
  ): {
    block: string;
    hash: string;
    entryIds: string[];
    /**
     * The selection (sent now or already sent earlier in this conversation) has an `unverified` note, text that may
     * have come from third parties. The turn that sees it does not record a directive.
     */
    includesUnverified?: boolean;
  };
}

// ---- sessions -----------------------------------------------------------------

export interface SessionSummary {
  sessionId: string;
  projectDir: string;
  cwd: string | null;
  title: string | null;
  aiTitle: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  entrypoint: string | null;
  sizeBytes: number;
  mtimeMs: number;
  kind: "interactive" | "headless" | "assistant";
}
export interface SessionsModule {
  list(q?: { project?: string; since?: number; query?: string; limit?: number }): Promise<SessionSummary[]>;
  search(q: {
    query: string;
    project?: string;
    limit?: number;
    maxScanBytes?: number;
  }): Promise<{ session: SessionSummary; snippets: string[] }[]>;
  read(q: {
    sessionId: string;
    fromTurn?: number;
    /** Only the last N turns (read from the end of the file); ignores `fromTurn`. */
    lastTurns?: number;
    maxChars?: number;
    includeToolResults?: boolean;
  }): Promise<{
    turns: { role: "user" | "assistant"; at: number | null; text: string }[];
    truncated: boolean;
  }>;
  /** Live state (read-only) of a session and its subagents; heuristic, untrusted content. */
  status(q: { sessionId: string }): Promise<object>;
  send(q: {
    sessionId: string;
    text: string;
    mode: "resume" | "fork";
    delegated?: "readonly" | "approve-each" | "auto";
  }): Promise<{ text: string; sessionId: string }>;
  create(q: {
    /** Absent = the sessions work folder (`assistant.sessions.workDir`). */
    projectDir?: string;
    prompt: string;
    name?: string;
    delegated?: "readonly" | "approve-each" | "auto";
    /** Create even when a visible session with the same name exists. */
    allowSameName?: boolean;
  }): Promise<{ sessionId: string; text: string }>;
}

// ---- async delegation, notices, TOTP, secrets screen and unlock --------------------
// Contracts only (types and ports).

/** States of a `delegations` row; the fixed text per state lives in the descriptor. */
export const DELEGATION_STATES = [
  "queued",
  "awaiting_handoff",
  "started",
  "completed",
  "completed_not_relayed",
  "relayed",
  "failed",
  "timed_out_unknown",
] as const;
export type DelegationState = (typeof DELEGATION_STATES)[number];

/** Failure classes recorded on a delegation (without content). */
export const DELEGATION_FAILURE_CLASSES = ["budget", "turns", "crashed", "cancelled", "refused"] as const;
export type DelegationFailureClass = (typeof DELEGATION_FAILURE_CLASSES)[number];

export interface DelegationRecord {
  id: string;
  kind: string;
  targetSessionId: string | null;
  mode: string;
  state: DelegationState;
  failureClass: DelegationFailureClass | null;
  liveOverride: boolean;
  unlocked: boolean;
  unlockId: string | null;
  queuedAt: number | null;
  startedAt: number;
  endedAt: number | null;
  resultRelayedAt: number | null;
  costUsd: number | null;
}

/** Returned immediately by the send and create tools: execution continues detached. */
export interface DelegationAccepted {
  accepted: true;
  delegationId: string;
  idempotencyKey: string;
}

export interface DelegationManager {
  /** Accepts the already approved request and returns at once; the result is always delivered or stays recorded. */
  accept(req: {
    kind: "send" | "create";
    sessionId: string | null;
    projectDir?: string;
    text: string;
    name?: string;
    idempotencyKey?: string;
  }): Promise<DelegationAccepted>;
  get(delegationId: string): DelegationRecord | null;
  /** `/cancel` and `wa sessions cancel`: kills the process group. */
  cancel(delegationId: string): Promise<boolean>;
}

/** Kind of notice a session may send. */
export const NOTIFY_KINDS = ["question", "final_report", "progress"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export interface SessionNotification {
  id: string;
  delegationId: string;
  sessionId: string;
  kind: NotifyKind;
  source: "tool" | "cli" | "run_output";
  state: "queued" | "relayed" | "answered" | "expired";
  /** Always tainted: session text is untrusted data. */
  tainted: true;
  /** Message of the report sent to the owner; it is what a quoted reply must match. */
  questionMessageId: string | null;
  receivedAt: number;
}

export interface NotifyService {
  /** Validates token, kind, size, rate and idempotency; returns `accepted:false` with the refusal class. */
  agentNotify(input: {
    token: string;
    kind: NotifyKind;
    text: string;
    source: SessionNotification["source"];
  }): Promise<{ accepted: true; notifyId: string } | { accepted: false; reason: string }>;
}

/** Assistant entry point for a session notice, alongside `ingestRoutineFire` of the routines module. */
export type IngestSessionEvent = (event: {
  notificationId: string;
  delegationId: string;
  sessionId: string;
  kind: NotifyKind;
}) => Promise<void>;

/** Looks up the open session question that the quoted message represents. */
export interface QuestionLookup {
  byQuestionMessageId(chatJid: string, messageId: string): SessionNotification | null;
  openQuestions(): SessionNotification[];
}

/** Result of a TOTP code; no variant carries the code or the secret. */
export type TotpOutcome = "accepted" | "wrong" | "replayed" | "locked" | "not_enrolled" | "malformed";

export interface TotpStatus {
  enrolled: boolean;
  lockedUntil: number | null;
  failedCount: number;
}

export interface TotpGate {
  /** The proposal and code pair comes from the secrets screen, in memory, and is neither stored nor logged. */
  submit(input: { proposalId: string | null; code: string; at: number }): Promise<{ outcome: TotpOutcome }>;
  /** Verification for the owner's CLI (no proposal). */
  verifyCli(code: string, at: number): Promise<{ outcome: TotpOutcome }>;
  status(): TotpStatus;
}

/** Minimal message shape the secrets screen needs to see (never stored). */
export interface SecretScreenCandidate {
  chatJid: string;
  id: string;
  fromMe: boolean;
  text: string | null;
  timestamp: number;
}

/**
 * Secrets screen: runs before anything from the received batch is stored. The default (no screen) lets everything
 * through. `scrubbed` keeps only `(chat, id, instant)`, never text.
 */
export interface SecretScreen {
  partition<T extends SecretScreenCandidate>(
    batch: readonly T[],
  ): { passed: T[]; scrubbed: { chatJid: string; id: string; receivedAt: number }[] };
}

/** Target of a bypass unlock: valid only for the exact target. */
export const UNLOCK_TARGET_KINDS = ["session", "routine", "run_kind"] as const;
export type UnlockTargetKind = (typeof UNLOCK_TARGET_KINDS)[number];

export const UNLOCK_GRANT_CHANNELS = ["cli", "chat_totp"] as const;
export type UnlockGrantChannel = (typeof UNLOCK_GRANT_CHANNELS)[number];

export interface UnlockRecord {
  id: string;
  targetKind: UnlockTargetKind;
  targetId: string;
  expiresAt: number | null;
  grantedAt: number;
  grantChannel: UnlockGrantChannel;
  revokedAt: number | null;
}

export interface UnlockService {
  /** Active unlock that matches the target exactly, or `null`. No inheritance for children or forks. */
  activeFor(target: { kind: UnlockTargetKind; id: string }, now: number): UnlockRecord | null;
  list(now: number): UnlockRecord[];
  revoke(selector: { id?: string; targetId?: string; all?: boolean }, now: number): Promise<number>;
}

// ---- assistant storage (agent.sqlite) ------------------------------

/** Single state of `agent_state` (row id = 1). */
export interface AgentState {
  paused: boolean;
  pausedReason: string | null;
  pausedAt: number | null;
  lastSeq: number;
  claudeSessionId: string | null;
  sessionStartedAt: number | null;
  sessionTurns: number;
  sessionLastTotalCost: number;
  personaVersion: number;
  memoryHashSent: string | null;
  /** The usage-limit block is per account (`agent_backend_state`); the old `blocked_until` column is not read. */
  consecutiveFailures: number;
}

/** What started a run: an owner message (phone or `simulate`), a session notice (wake) or a revival. */
export type RunTriggerKind =
  | TriggerSource
  | "notify_wake"
  | "revival"
  | "watch_fire"
  /** Group assistant reply (ephemeral, tainted run, restricted profile). */
  | "group_reply"
  | "card_reply"
  | "transcript_fix"
  /** The short no-tools turn that writes the continuity summary when a conversation's session is replaced. */
  | "context_summary"
  /** The independent judge of third-party content: a no-tools run that returns one verdict (never a turn). */
  | "taint_judge"
  /**
   * Recovery turn for the owner's own messages that arrived late (daemon was down). They are his words, read as
   * `fromMe` of the own chat, so they count as authorized by the owner for passing on to sessions.
   */
  | "late_recovery"
  /**
   * A turn of the panel chat whose whole request is text the signed-in owner typed there: no attached file, no
   * recording, no pending item with a third-party dossier, no quote of a tainted answer. It counts as the owner's own
   * speech like `phone`. Any other turn of the panel chat keeps the plain `web` trigger and has no owner role.
   */
  | "web_owner";

/** Row of `agent_runs`. */
export interface RunRecord {
  runId: string;
  triggerKind: RunTriggerKind;
  inboxIds: string[];
  startedAt: number;
  endedAt: number | null;
  status: "running" | "ok" | "error" | "interrupted" | "cancelled";
  claudeSessionId: string | null;
  model: string | null;
  numTurns: number | null;
  costUsd: number | null;
  failure: ClaudeRunResult["failure"] | null;
  tainted: boolean;
  delegatedSessionId: string | null;
  /**
   * Panel write or control tools the turn called (duty measurement, ADR 0007). Written when the run ends; absent on a
   * record that was not read from the store, and 0 on a run that has not ended or called none.
   */
  panelWriteCalls?: number;
}

/** A tool called in an own-chat run (only name, outcome and duration; never an argument or text). */
export interface RunTraceTool {
  name: string;
  /** `ok` or `error` (the tool's outcome). */
  outcome: "ok" | "error";
  /** `null` when the duration was not recorded. */
  durationMs: number | null;
  at: number;
}

/** Trace of an own-chat run, without message content or secrets. */
export interface RunTrace {
  runId: string;
  trigger: RunTriggerKind;
  /** Model of the run (the account queue backend is not recorded per run). */
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: RunRecord["status"];
  /** Only the failure kind (`RunRecord.failure`), never text. */
  failure: RunRecord["failure"];
  /** Reply parts sent to the own chat by this run (0 = nothing was sent). */
  replyParts: number;
  tools: RunTraceTool[];
}

/**
 * `AgentStore` aggregates the repositories of `agent.sqlite`.
 */
export interface AgentStore {
  readonly inbox: InboxStore;
  readonly ledger: OutboundLedger;
  readonly state: {
    get(): AgentState;
    patch(patch: Partial<AgentState>): AgentState;
  };
  readonly runs: {
    insert(run: RunRecord): void;
    update(runId: string, patch: Partial<RunRecord>): void;
    get(runId: string): RunRecord | null;
    list(limit: number): RunRecord[];
  };
  readonly approvals: {
    insert(record: ApprovalRecord, codeHash: string): void;
    update(id: string, patch: Partial<ApprovalRecord>): void;
    get(id: string): ApprovalRecord | null;
    listPending(): ApprovalRecord[];
    list(limit: number): ApprovalRecord[];
  };
  close(): void;
}

// ---- assistant facade (RPC surface; NOT part of `WaApi`) --------

export interface AgentStatus {
  enabled: boolean;
  paused: boolean;
  pausedReason: string | null;
  runningRunId: string | null;
  queueDepth: number;
  lastSeq: number;
  consecutiveFailures: number;
  pendingApprovals: number;
  session: { id: string | null; turns: number; startedAt: number | null };
}

export interface SimulateResult {
  decision: TriggerDecision;
  /** Synthetic `sim:<uuid>` id of the entry. */
  messageId: string;
  runId: string | null;
  /** Text of the replies when `replyMode` is `capture`. */
  captured?: string[];
}

export interface AssistantApi {
  agentStatus(): Promise<AgentStatus>;
  agentPause(input: { reason?: string }): Promise<{ paused: true }>;
  /** Protected by the human gate. */
  agentResume(): Promise<{ paused: false }>;
  agentKill(): Promise<{ cancelledRuns: number }>;
  /**
   * Runs the recovery turn over the owner's messages that arrived late and were not processed yet (only what is
   * already stored in the database; never text coming from the command). `cli` actor only.
   */
  agentCatchUp(input: { sinceMs?: number }): Promise<{ ran: number; skipped: number }>;
  /** `cli` actor only. */
  agentSimulate(input: {
    text?: string;
    audioPath?: string;
    replyMode?: "self_chat" | "capture";
  }): Promise<SimulateResult>;
  agentRuns(input?: { limit?: number }): Promise<RunRecord[]>;
  /**
   * The turns that ended in `[since, until)` with no text: id, moment, channel and the number of panel write or
   * control tools called (duty measurement, ADR 0007). `cli` actor only.
   */
  agentTurnStats(input: { since: number; until: number }): Promise<{
    turns: { turnId: string; at: number; channel: string; panelWriteCalls: number }[];
  }>;
  /** Trace of the runs (newest first); with `runId` (or `last`) returns only that one. */
  agentTraces(input?: { sinceMs?: number; limit?: number; runId?: string }): Promise<RunTrace[]>;
  agentApprovals(input?: { limit?: number }): Promise<ApprovalRecord[]>;
  // memory, sessions and the permission tool are routed to the modules above
}

// ---- WaService seams and composition root ---------------------------

/** Event delivered to whoever subscribes to `onInbound`: an already persisted message. */
export interface InboundEvent {
  message: Message;
  /** True in a history sync batch (the assistant ignores it). */
  history: boolean;
  /** Epoch ms at which the daemon persisted the message. */
  receivedAt: number;
}
export type InboundListener = (event: InboundEvent) => void;

/** What the ledger needs to know about any send that lands in the own chat. */
export interface SelfChatSendEntry {
  messageId: string;
  chatJid: string;
  purpose: LedgerPurpose;
}
/** Called BEFORE the call to the driver. If it throws, the send is aborted (fail closed). */
export type SelfChatSendHook = (entry: SelfChatSendEntry) => void;

/** Dedicated limiter for the assistant's replies. Throws `WaError("RATE_LIMITED")` when exceeded. */
export interface SelfSendLimiter {
  check(): void;
}

// ---- group send confirmation ---------------------------------------------------------

/** What is going to happen in the group (the card says the verb; the audit uses the service action). */
export type GroupSendAction =
  | "send_text"
  | "send_media"
  | "send_location"
  | "send_contact"
  | "send_poll"
  | "send_forward"
  | "send_edit"
  | "send_delete"
  | "react"
  | "group_create"
  | "group_update"
  | "group_participants"
  | "group_leave";

/**
 * Confirmation request for ONE send to a group, built by the `WaService` from the real input (never from the
 * requester's prose). `body` is the exact content that goes to the group, already in the card's format;
 * `contentHash` binds the owner's answer to this group and this content (single use).
 */
export interface GroupSendConfirmRequest {
  groupJid: string;
  /**
   * Group name for the card (third-party text, already flattened by the service into a short line without
   * control characters); without a name, the last digits of the id. On creation, the name of the new group.
   * `groupJid` is empty on creation.
   */
  groupLabel: string;
  action: GroupSendAction;
  body: string;
  contentHash: string;
  /** Who requested it (`daemon` = direct use of the service). */
  actor: ActorKind | "daemon";
  /** Assistant run that requested it (only with actor `assistant`). */
  runId: string | null;
  /**
   * Warning when another group or known conversation has the same normalized name; `null` without a namesake.
   * Optional so older test fakes are not forced to implement it.
   */
  groupWarning?: string | null;
  /** Media that goes to the owner's chat before the card; `null` without media. */
  preview?: GroupSendPreview | null;
}

/** Media of a group send shown to the owner before the card. */
export type GroupSendPreview =
  /** Private copy (the same one that goes to the group). */
  | { type: "file"; path: string; kind: MediaKind; mimetype: string | null; fileName: string }
  /** Stored message that is going to be forwarded: it is forwarded the same way to the owner's chat. */
  | { type: "forward"; chatJid: string; messageId: string };

/** Outcome of the card. Only `approved` lets the send proceed, and only with the same `contentHash`. */
export type GroupSendVerdict =
  | { kind: "approved"; contentHash: string }
  | { kind: "declined" }
  /** The owner asked for an adjustment: `instruction` is his words; nothing was sent and the new text needs another card. */
  | { kind: "adjust"; instruction: string }
  /**
   * The owner took the request to the assistant to adjust it there (panel): nothing was sent, the requester must not repeat
   * it nor act on its own, and a new request will come when the assistant opens it.
   */
  | { kind: "adjust_with_assistant" }
  | { kind: "expired" }
  /** The requester gave up (connection closed, run ended) or the assistant stopped. */
  | { kind: "cancelled" }
  | { kind: "refused"; reason: GroupSendRefusal };

export type GroupSendRefusal =
  /** Assistant run the owner did not ask for (session notice, watch, routine): nobody to answer. */
  | "unattended"
  | "too_many_pending"
  /** The card could not be sent to the owner. */
  | "card_not_sent"
  /** The media of the send could not be shown to the owner before the card. */
  | "preview_not_sent";

/** The language in force and where it comes from (`env` = `WA_AGENT_LANG`, `config` = `config.json`). */
export interface LanguageState {
  locale: Locale;
  from: "env" | "config" | "default";
}

/** Port of the chat `/lang` command: reads and persists the communication language. */
export interface LanguageControl {
  /** The language in force now. */
  current(): Promise<LanguageState>;
  /** Persists `locale` in `config.json` and returns the language in force afterwards (the environment can still win). */
  save(locale: Locale): Promise<LanguageState>;
}

/** What the daemon knows about an open group card, for the panel's detail page (the real request, never a model's words). */
export interface OpenGroupCardFacts {
  id: string;
  request: GroupSendConfirmRequest;
  /** The requesting run read third-party content (or the request came from a session or an MCP client). */
  tainted: boolean;
  expiresAt: number;
}

/** Port of the group send confirmation card. Implemented by the assistant (it reads the owner's replies). */
export interface GroupSendConfirmer {
  /** Sends the card and waits for the owner's reply. `signal` cancels (the requester gave up). Never throws because of content. */
  confirm(request: GroupSendConfirmRequest, signal?: AbortSignal): Promise<GroupSendVerdict>;
}

/**
 * What the `WaService` offers the assistant beyond `WaApi`: inbound subscription, the ledger hook and sending to
 * the own chat. The module receives `WaApi & AssistantHost` by injection, never the concrete service.
 */
export interface AssistantHost extends SelfChatSender {
  /** Called after persistence. Listener errors are isolated and logged; they never affect ingestion. */
  onInbound(listener: InboundListener): () => void;
  /** Registers a ledger hook. Every send to the own chat (any actor) goes through it before the driver. */
  registerSelfChatSend(hook: SelfChatSendHook): () => void;
  setSelfSendLimiter(limiter: SelfSendLimiter | null): void;
  /**
   * Chats (the group assistant's groups) whose sends, from any actor, are also recorded in the outbound ledger
   * BEFORE the driver, like those of the own chat: this is what separates the daemon's message from the owner's,
   * which uses the same account.
   */
  setOutboundLedgerChats?(jids: ReadonlySet<string>): void;
  /** Turns on (or off, with `null`) the group send confirmation card. Without it, groups are denied. */
  setGroupSendConfirmer?(confirmer: GroupSendConfirmer | null): void;
  /** Turns on (or off) the single routing of the own chat: outside `wait`/`new` stop seeing that chat. */
  setSelfChatRouted?(on: boolean): void;
  /** The account's own LID, when known (mention of the owner in groups). */
  selfLid?(): string | null;
  /** Profile name of the account itself, when known. */
  selfName?(): string | null;
}

/** Tool scope of a run token: `notify` authorizes only the `wa-notify` server. */
export type RunTokenScope = "notify";

/** Per-run tokens: 32 random bytes, in memory only (the hash goes to the database). */
export interface RunTokenIssuer {
  /** Generates the run token; the caller hands it to the MCP child through the environment and never logs it. */
  issue(runId: string, scope?: RunTokenScope): string;
  /** Scope recorded for the run, if any (absent = a regular assistant token). */
  scopeOf?(runId: string): RunTokenScope | undefined;
  revoke(runId: string): void;
  /** sha256 hash in hex, for `agent_runs.token_hash`. */
  hashOf(runId: string): string | null;
}
export interface RunTokenVerifier {
  /** Returns the `runId` of a valid token (active run) or null. Constant-time comparison. */
  verify(token: string): string | null;
}

/** Who may call a module route (explicit actor rule, required of every route). */
export type ModuleRouteActors = readonly ActorKind[];

export interface ModuleRpcContext {
  signal?: AbortSignal;
  /** Actor already authenticated by the server (`assistant` only with a valid token). */
  actor: ActorKind;
  /** Present when the actor is `assistant`. */
  runId: string | null;
  /** Delegation notice token, only for the `session` actor (never logged). */
  notifyToken?: string;
}
export interface ModuleRpcRoute {
  schema: z.ZodType;
  /** Accepted actors; any other receives `POLICY_DENIED`. `human_only` = `["cli"]`. */
  actors: ModuleRouteActors;
  call(input: unknown, ctx: ModuleRpcContext): Promise<unknown>;
}

/** What a stream route receives when a client opens it. */
export interface ModuleStreamContext {
  /** The query string of the request. */
  query: URLSearchParams;
  /** Actor already authenticated by the server (`assistant` only with a valid token). */
  actor: ActorKind;
  runId: string | null;
}
/** Where a stream route writes. `write` returns `false` once the client is gone or too far behind (it was cut). */
export interface ModuleStreamSink {
  write(chunk: string): boolean;
}
/** An opened stream: its content type and the loop that feeds the client. */
export interface ModuleStream {
  contentType: string;
  /**
   * Runs after the response headers went out (status 200 first, so the client knows the stream is open before any
   * line). Returns, or resolves, when the stream ends on its own or when `signal` aborts (the client closed).
   */
  run(sink: ModuleStreamSink, signal: AbortSignal): void | Promise<void>;
}
/**
 * Route `GET /stream/<name>`, beside `/rpc`, on the same socket. `open` validates and may refuse by throwing a `WaError`
 * (the answer is then the usual error envelope with its status, since no header went out yet); it must not start work
 * that outlives the stream. A route accepts only the actors it lists.
 */
export interface ModuleStreamRoute {
  actors: ModuleRouteActors;
  open(ctx: ModuleStreamContext): ModuleStream | Promise<ModuleStream>;
}

/** What a blob route receives: the query, the id in the path (`/stream/<name>/<id>`), the byte range asked for and the body. */
export interface ModuleBlobRequest {
  query: URLSearchParams;
  /** The part of the path after the route name, or `null` when there is none. */
  id: string | null;
  /** The raw `Range` header, or `null`. */
  range: string | null;
  /** The request body (`PUT`); empty for a `GET`. Read it to the end or stop reading and answer. */
  body: AsyncIterable<Uint8Array>;
  actor: ActorKind;
  runId: string | null;
  /** Aborts when the client goes away. */
  signal: AbortSignal;
}
/** The answer of a `GET` blob route: a status, headers and the bytes, streamed. */
export interface ModuleBlobResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: AsyncIterable<Uint8Array> | null;
}
/**
 * Binary routes beside `/rpc`, on the same socket: `PUT /stream/<name>?...` takes a body of any size, streamed, and
 * answers with the usual `{ ok, data }` envelope; `GET /stream/<name>/<id>` answers with bytes. A refusal is a `WaError`
 * (the usual error envelope). A route accepts only the actors it lists.
 */
export interface ModuleBlobRoute {
  actors: ModuleRouteActors;
  put?(request: ModuleBlobRequest): Promise<unknown>;
  get?(request: ModuleBlobRequest): Promise<ModuleBlobResponse>;
}

/** Route `POST /admin/<name>`. Always requires the `cli` actor. */
export interface ModuleAdminRoute {
  call(ctx: ModuleRpcContext): Promise<unknown>;
}

export type McpProfile = "full" | "readonly" | "assistant";
/** MCP tool declared by a module (filtered by profile, with the annotations applied). */
export interface ModuleMcpTool {
  name: string;
  title: string;
  description: string;
  /** Schema of the input object (the route's fields). */
  inputSchema: z.ZodObject;
  /** Name of the route in `rpcRoutes` that the tool calls. */
  rpcMethod: string;
  profiles: readonly McpProfile[];
  /**
   * Field of the route result that carries an image (`{ data: base64, mimeType }`). The MCP server takes the field
   * out of the structured content and returns it as an `image` block, which the model sees. Absent = JSON only.
   */
  imageField?: string;
  /** Deadline of the call to the daemon, in ms, when the route may take longer than the client default (30 s). */
  callTimeoutMs?: number;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    /** Interacts with the outside world (third parties, network). The server assumes `false` when absent. */
    openWorldHint?: boolean;
  };
}

/**
 * Descriptor each module exports. `TCliRegistrar` is the CLI command registrar (`(program, ctx) => void`); it
 * stays generic so `core` does not depend on `commander`.
 */
export interface AssistantModuleDescriptor<TCliRegistrar = unknown> {
  name: string;
  rpcRoutes: Readonly<Record<string, ModuleRpcRoute>>;
  adminRoutes?: Readonly<Record<string, ModuleAdminRoute>>;
  /** Long-lived `GET /stream/<name>` routes (the chat event stream). */
  streamRoutes?: Readonly<Record<string, ModuleStreamRoute>>;
  /** Binary `PUT`/`GET /stream/<name>` routes (the chat files). */
  blobRoutes?: Readonly<Record<string, ModuleBlobRoute>>;
  mcpTools: readonly ModuleMcpTool[];
  cliCommands: readonly TCliRegistrar[];
}

/** Dependencies handed to the runtime by the composition root. */
export interface AssistantRuntimeDeps<TConfig = unknown> {
  config: TConfig;
  stateDir: string;
  host: WaApi & AssistantHost;
  runTokens: RunTokenIssuer;
  clock: Clock;
  logger: {
    debug(obj: object | string, msg?: string): void;
    info(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
    error(obj: object | string, msg?: string): void;
  };
}

/** Lifecycle of the assistant inside the daemon. A failure in `start` is isolated: the daemon goes on without the assistant. */
export interface AssistantRuntime {
  readonly module: AssistantModuleDescriptor;
  start(): Promise<void>;
  /** Cancels runs, releases subscriptions and closes `agent.sqlite`. Idempotent. */
  stop(): Promise<void>;
  /**
   * Applies, to the running assistant, new values of the adjustable limits (key path to stored value, `null` = off),
   * without a restart: what the assistant reads from its configuration on each use sees them from then on. Only the
   * keys of the Settings registry are applied; anything else is ignored. Optional: a runtime without it keeps
   * the values it started with until the next start.
   */
  applyLiveSettings?(values: Readonly<Record<string, number | null>>): void;
}
export type AssistantRuntimeFactory<TConfig = unknown> = (
  deps: AssistantRuntimeDeps<TConfig>,
) => AssistantRuntime;
