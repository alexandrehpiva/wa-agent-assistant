/**
 * `SqliteAgentStore`: implementation of `AgentStore` on top of `node:sqlite` (`<state>/agent.sqlite`, a database of
 * its own). Synchronous, like `node:sqlite`. It does not store message text (that lives in `db.sqlite`), only
 * metadata; of the approval code it keeps only the hash.
 * It extends the contract's repositories with what the core needs (queries by status, cost per window, boot sweep,
 * retention).
 */

import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { CHAT_STREAM, ChannelId, type ConversationId } from "@wa-agent/contracts";
import {
  type AgentState,
  type AgentStore,
  type ApprovalRecord,
  type Clock,
  type IgnoreReason,
  type InboxRow,
  type InboxStatus,
  type InboxStore,
  type LedgerPurpose,
  type OutboundEntry,
  type OutboundLedger,
  type OutboundLookup,
  type RunRecord,
  systemClock,
  type TriggerSource,
} from "../../core/agent-ports.js";
import type { ChannelStores, ConversationPatch } from "../../core/channel-store.js";
import { type DbKeyProvider, DbPurpose } from "../../core/db-key.js";
import type { SqlDatabase, SqlInputValue } from "../../core/sql.js";
import type { MessageKind, WaError } from "../../core/types.js";
import { HOME_ACCOUNT_LABEL } from "../../policy/assistant-config-schema.js";
import { openDatabase } from "../../store/db-driver.js";
import { rollbackQuietly, runMigrations } from "../../store/migrations.js";
import { ConversationStore } from "../conversation/store.js";
import { TopicStore } from "../topics/store.js";
import {
  buildChannelEventStore,
  buildChannelFileStore,
  buildChannelMessageStore,
  buildConversationStateStore,
} from "./conversations.js";
import {
  buildAgentMigrations,
  ensureBackendStateTables,
  ensureBatch1Columns,
  ensureChannelFilesRecordedColumn,
  ensureChannelMessagesAttentionColumn,
  ensureChannelMessagesFlagsColumn,
  ensureChannelMessagesOwnerRequestColumn,
  ensureChannelMessagesReplyTosColumn,
  ensureConversationTables,
  ensurePanelWriteCallsColumn,
  type ModuleMigration,
} from "./migrations.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Retention: inbox, runs, tools and approvals 90 days; ledger 7 days. */
export const RETENTION = {
  inboxRunsApprovalsMs: 90 * DAY_MS,
  ledgerMs: 7 * DAY_MS,
  trustedLogMs: 7 * DAY_MS,
  /** Raw and corrected transcript of each voice note, for auditing (same window as the trusted log). */
  voiceTranscriptsMs: 7 * DAY_MS,
  /** A voice vocabulary term unused for this long is dropped (the rest stays, with a row cap). */
  voiceVocabularyMs: 180 * DAY_MS,
  /** Structural events of the web channel's journal (the contract's `journalRetentionDays`). */
  channelEventsMs: CHAT_STREAM.journalRetentionDays * DAY_MS,
} as const;
/** Row cap of the voice vocabulary; above it, the most used and the most recent rows stay. */
export const VOICE_VOCABULARY_MAX_ROWS = 400;

type Row = Record<string, SqlInputValue | undefined>;

export interface InboxStoreEx extends InboxStore {
  get(chatJid: string, messageId: string): InboxRow | null;
  has(chatJid: string, messageId: string): boolean;
  /** Rows with any of the statuses, most recent first. */
  latestByStatus(statuses: readonly InboxStatus[], limit: number): InboxRow[];
  byRun(runId: string): InboxRow[];
  list(limit: number): InboxRow[];
}

export type RunsStoreEx = AgentStore["runs"] & {
  /** Runs started at or after `since` (hourly limit). */
  countSince(since: number): number;
  /** Sum of `cost_usd` of runs started at or after `since` (daily budget). */
  costSince(since: number): number;
  setTokenHash(runId: string, tokenHash: string): void;
  recordTool(entry: {
    runId: string;
    at: number;
    toolName: string;
    tier: string | null;
    decision: string;
    target: string | null;
    summary: string | null;
  }): void;
  /** Runs started at or after `since`, newest first. */
  listSince(since: number, limit: number): RunRecord[];
  /**
   * The turns that ended in `[since, until)`, oldest first, with no text: what the duty measurement reads. A turn is a
   * run of the conversation that ended; the runs that are not turns of the owner's conversation (the transcription
   * correction and the ephemeral replies to groups and cards) are left out.
   */
  turnStatsBetween(since: number, until: number): TurnStatRow[];
  /** Tools called by the run, in order. */
  toolsOf(runId: string): RunToolRow[];
  /** Reply parts (text or voice) the run sent to the own chat. */
  replyPartsOf(runId: string): number;
};

/** One turn for the duty measurement: ids and counts only. `channel` is the trigger kind of the run. */
export interface TurnStatRow {
  turnId: string;
  at: number;
  channel: string;
  panelWriteCalls: number;
}

/** Trigger kinds that are not turns of the owner's conversation, so the duty measurement leaves them out. */
const NON_TURN_TRIGGERS = [
  "transcript_fix",
  "group_reply",
  "card_reply",
  "context_summary",
  "taint_judge",
] as const;

/** A row of `agent_run_tools` read back. */
export interface RunToolRow {
  n: number;
  at: number;
  toolName: string;
  decision: string;
  summary: string | null;
}

export interface BootSweep {
  inbox: InboxRow[];
  runs: number;
  approvals: number;
}

export interface MainSessionsStore {
  has(sessionId: string): boolean;
  list(): string[];
}

export type TrustedLogKind = "owner" | "daemon" | "assistant";

/**
 * Log of what the daemon knows to be trustworthy: the owner's literal speech and the daemon's fixed-text notices.
 * Also the assistant's reply. An `assistant` entry carries the `runId`, and the read checks `agent_runs.status` (a run
 * that did not end well never comes out of here) and `agent_runs.tainted`: the reply of a tainted run comes out marked
 * `tainted`, so it enters the history as data.
 */
export interface TrustedLogStore {
  add(entry: {
    kind: TrustedLogKind;
    text: string;
    at: number;
    runId?: string | null;
    /** The conversation the entry belongs to; absent means `whatsapp`, the only one before the web channel. */
    conversationId?: ConversationId;
  }): void;
  /**
   * Entries from `since` on, oldest first (at most `limit`, the most recent ones). With `conversationId`, only that
   * conversation's entries: the history a restarted session receives never carries another channel's words.
   */
  recent(
    since: number,
    limit: number,
    conversationId?: ConversationId,
  ): { kind: TrustedLogKind; text: string; at: number; tainted?: boolean }[];
}

/** How the correction of a voice note's transcript ended. */
export const TRANSCRIPT_FIX_OUTCOMES = [
  "corrected",
  "unchanged",
  "disabled",
  "timeout",
  "failed",
  "rejected",
] as const;
export type TranscriptFixOutcome = (typeof TRANSCRIPT_FIX_OUTCOMES)[number];

/** Where the sighting of a term came from (the owner's speech or the recent chat context). */
export type VocabularySource = "voice" | "context";

export interface VocabularyRow {
  /** The spelling that counts (the last seen in the owner's speech, otherwise the most recent). */
  term: string;
  uses: number;
  firstAt: number;
  lastAt: number;
  /** How Whisper tends to misspell the term (up to 4, without third-party text). */
  heardAs: string[];
}

/**
 * Durable voice vocabulary: terms the owner uses (clients, projects, people, tools) with a count and the date of last
 * use. It only keeps short terms already validated by `cleanVocabularyTerm`; never message text.
 */
export interface VoiceVocabularyStore {
  touch(
    entries: readonly { term: string; heardAs?: readonly string[]; source: VocabularySource; at: number }[],
  ): void;
  /** The most recent terms first (at most `limit`). */
  list(limit: number): VocabularyRow[];
  count(): number;
}

export interface VoiceTranscriptRecord {
  messageId: string;
  chatJid: string;
  /** What the transcriber (Whisper) returned, uncorrected. */
  rawText: string;
  /** The text used for the turn (the corrected one, or the raw one when the correction was not accepted). */
  usedText: string;
  outcome: TranscriptFixOutcome;
  /** Epoch ms. */
  at: number;
}

/**
 * The two readings of each of the owner's voice notes. The raw one is never lost: it stays here for auditing and is
 * the one that counts when the correction fails. It is the owner's text (their voice); retained for 7 days, like the
 * trusted log.
 */
export interface VoiceTranscriptStore {
  record(entry: VoiceTranscriptRecord): void;
  get(chatJid: string, messageId: string): VoiceTranscriptRecord | null;
  /** Records a transcription attempt that produced no text (failure, empty, or media unavailable). */
  noteAttempt(entry: VoiceAttemptRecord): void;
  /** Attempts without text for a voice note, or `null` when it never failed. */
  attempts(chatJid: string, messageId: string): VoiceAttemptState | null;
  /**
   * Voice notes and phone audios in chat `chatJid` received between `since` and `until` (epoch ms) that have no stored
   * transcript, most recent first. The caller decides whether each one is the owner's speech.
   */
  missingTranscripts(chatJid: string, since: number, until: number, limit: number): InboxRow[];
}

/** How a transcription attempt that left no text ended. */
export const VOICE_ATTEMPT_OUTCOMES = ["failed", "empty", "media_unavailable"] as const;
export type VoiceAttemptOutcome = (typeof VOICE_ATTEMPT_OUTCOMES)[number];

export interface VoiceAttemptRecord {
  chatJid: string;
  messageId: string;
  outcome: VoiceAttemptOutcome;
  /** Epoch ms. */
  at: number;
}

export interface VoiceAttemptState {
  count: number;
  lastOutcome: VoiceAttemptOutcome;
  lastAt: number;
}

/**
 * Why a queue account is blocked. `usage_limit`: until the reset time Claude gave; `usage_limit_no_reset`: usage
 * limit with no reset time, until a new short check (it is not a reset time); `needs_login`: not logged in, until the
 * next check.
 */
export type BackendBlockReason = "usage_limit" | "usage_limit_no_reset" | "needs_login";

/** Persisted state of a queue account (`agent_backend_state`). Times in epoch ms. */
export interface BackendStateRecord {
  /** Stable account identity (resolved folder, or the label of `~/.claude`): renaming the queue id does not change it. */
  account: string;
  /** Last id under which the account appeared in the queue (only to tell the owner). */
  backendId: string;
  blockedUntil: number | null;
  blockReason: BackendBlockReason | null;
  /** When the block was recorded: a success of an attempt that started before it does not clear it. */
  blockedAt: number | null;
  /**
   * Real account (6-hex `accountHash`) behind the folder when the block was recorded; `null` when it was unknown (also
   * the case of rows written before this column existed). A block applies only to the account it was recorded for.
   */
  blockIdentity: string | null;
  lastAnsweredAt: number | null;
  lastFailure: string | null;
  updatedAt: number;
}

/** A queue account as the repository knows it: the identity and the current id. */
export interface BackendAccountRef {
  account: string;
  backendId: string;
}

/**
 * Each transition is a conditional, atomic write in SQL (never read the row and rewrite it whole): two parallel runs
 * on the same account do not erase what the other recorded.
 */
export interface BackendStateStore {
  get(account: string): BackendStateRecord | null;
  list(): BackendStateRecord[];
  /**
   * The attempt that started at `startedAt` answered: clears the block and the last failure only if they were recorded
   * BEFORE it (a usage limit recorded by another run after this one started still stands). `answeredMain` stamps the
   * time of the main conversation's answer.
   */
  recordSuccess(ref: BackendAccountRef, input: { startedAt: number; answeredMain: boolean }): void;
  recordBlock(
    ref: BackendAccountRef,
    block: { reason: BackendBlockReason; until: number; failure: string; identity?: string | null },
  ): void;
  /** A failure that does not block the account: only the last failure changes. */
  recordFailure(ref: BackendAccountRef, failure: string): void;
  /** The `claude` conversation `sessionId` belongs to this account (only it can resume it). */
  bindSession(sessionId: string, account: string): void;
  /** The account that opened the conversation, or `null` when none registered it (then it is not resumed). */
  ownerOf(sessionId: string): string | null;
}

/** Conversation ownership unused for this long leaves the table; the conversation then restarts with the daemon's context. */
export const BACKEND_SESSION_TTL_MS = 90 * 24 * 3_600_000;

export interface AgentStoreEx extends AgentStore, ChannelStores {
  /** State of each account in the assistant's queue (block, conversation, last answer). */
  readonly backends: BackendStateStore;
  /** The conversation thread: targets, deliveries, open questions, action ledger and session aliases. */
  readonly conversation: ConversationStore;
  /** Per-topic working memory (the model decides; the daemon stores it, injects it and applies the time ceiling). */
  readonly topics: TopicStore;
  /** The owner's speech and daemon notices, to restart the main conversation without third-party text. */
  readonly trustedLog: TrustedLogStore;
  /** Raw and corrected transcripts of voice notes. */
  readonly voiceTranscripts: VoiceTranscriptStore;
  /** Durable voice vocabulary (short terms with a count and last use). */
  readonly vocabulary: VoiceVocabularyStore;
  /** Queries over the outbound ledger (parts of a reply per run), read-only. */
  readonly outbound: OutboundLookup;
  readonly inbox: InboxStoreEx;
  readonly runs: RunsStoreEx;
  /** Claude sessions that have been the assistant's main conversation (persisted; never derived from runs). */
  readonly mainSessions: MainSessionsStore;
  /** The open connection, for the memory and sessions modules (which have their own tables in the same file). */
  readonly db: SqlDatabase;
  /** Boot: `running`/`queued` become `interrupted`, `running` runs likewise, pending approvals expire. */
  sweepBoot(): BootSweep;
  /** Retention; returns how many rows it removed. */
  prune(): number;
}

export interface AgentStoreOptions {
  /** File path or `":memory:"`. */
  path: string;
  clock?: Clock;
  /** Migrations of the modules besides memory (sessions). */
  extraMigrations?: readonly ModuleMigration[];
  /** Migrations of new modules (journal etc.), applied after `batch1`; they never go into `extraMigrations`. */
  laterMigrations?: readonly ModuleMigration[];
  /** Database key. Default: the provider registered by the `wa` binary (Keychain); tests: no key. */
  keyProvider?: DbKeyProvider;
  /**
   * Told when the backup that precedes the first creation of the conversation tables fails. The daemon passes a
   * logger so that a full disk does not keep the assistant (and WhatsApp) from starting; without it the failure
   * stops the open.
   */
  onBackupFailed?: (error: WaError) => void;
}

function toInt(value: boolean): number {
  return value ? 1 : 0;
}

function inboxFromRow(r: Row): InboxRow {
  return {
    messageId: String(r.message_id),
    chatJid: String(r.chat_jid),
    seq: Number(r.seq),
    source: String(r.source) as TriggerSource,
    kind: String(r.kind) as MessageKind,
    msgTimestamp: Number(r.msg_timestamp),
    receivedAt: Number(r.received_at),
    status: String(r.status) as InboxStatus,
    reason: r.reason == null ? null : (String(r.reason) as IgnoreReason),
    runId: r.run_id == null ? null : String(r.run_id),
    textLen: r.text_len == null ? null : Number(r.text_len),
  };
}

function runFromRow(r: Row): RunRecord {
  let inboxIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(String(r.inbox_ids_json));
    if (Array.isArray(parsed)) inboxIds = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    inboxIds = [];
  }
  return {
    runId: String(r.run_id),
    triggerKind: String(r.trigger_kind) as RunRecord["triggerKind"],
    inboxIds,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at == null ? null : Number(r.ended_at),
    status: String(r.status) as RunRecord["status"],
    claudeSessionId: r.claude_session_id == null ? null : String(r.claude_session_id),
    model: r.model == null ? null : String(r.model),
    numTurns: r.num_turns == null ? null : Number(r.num_turns),
    costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
    failure: r.failure == null ? null : (String(r.failure) as RunRecord["failure"]),
    tainted: Number(r.tainted) === 1,
    delegatedSessionId: r.delegated_session_id == null ? null : String(r.delegated_session_id),
    panelWriteCalls: r.panel_write_calls == null ? 0 : Number(r.panel_write_calls),
  };
}

/** A row of `agent_backend_state` (also read by `wa doctor`, read-only). */
export function backendStateFromRow(r: Row): BackendStateRecord {
  return {
    account: String(r.account),
    backendId: String(r.backend_id),
    blockedUntil: r.blocked_until == null ? null : Number(r.blocked_until),
    blockReason: r.block_reason == null ? null : (String(r.block_reason) as BackendBlockReason),
    blockedAt: r.blocked_at == null ? null : Number(r.blocked_at),
    blockIdentity: r.block_identity == null ? null : String(r.block_identity),
    lastAnsweredAt: r.last_answered_at == null ? null : Number(r.last_answered_at),
    lastFailure: r.last_failure == null ? null : String(r.last_failure),
    updatedAt: Number(r.updated_at),
  };
}

function approvalFromRow(r: Row): ApprovalRecord {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    toolUseId: String(r.tool_use_id),
    toolName: String(r.tool_name),
    inputHash: String(r.input_hash),
    tier: String(r.tier) as ApprovalRecord["tier"],
    summary: String(r.summary),
    status: String(r.status) as ApprovalRecord["status"],
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    decidedAt: r.decided_at == null ? null : Number(r.decided_at),
    requestMessageId: r.request_message_id == null ? null : String(r.request_message_id),
    decidedByMessageId: r.decided_by_message_id == null ? null : String(r.decided_by_message_id),
  };
}

const STATE_COLUMNS: Record<keyof AgentState, string> = {
  paused: "paused",
  pausedReason: "paused_reason",
  pausedAt: "paused_at",
  lastSeq: "last_seq",
  claudeSessionId: "claude_session_id",
  sessionStartedAt: "session_started_at",
  sessionTurns: "session_turns",
  sessionLastTotalCost: "session_last_total_cost",
  personaVersion: "persona_version",
  memoryHashSent: "memory_hash_sent",
  consecutiveFailures: "consecutive_failures",
};

const INBOX_COLUMNS: Record<keyof InboxRow, string> = {
  messageId: "message_id",
  chatJid: "chat_jid",
  seq: "seq",
  source: "source",
  kind: "kind",
  msgTimestamp: "msg_timestamp",
  receivedAt: "received_at",
  status: "status",
  reason: "reason",
  runId: "run_id",
  textLen: "text_len",
};

const RUN_COLUMNS: Record<keyof RunRecord, string> = {
  runId: "run_id",
  triggerKind: "trigger_kind",
  inboxIds: "inbox_ids_json",
  startedAt: "started_at",
  endedAt: "ended_at",
  status: "status",
  claudeSessionId: "claude_session_id",
  model: "model",
  numTurns: "num_turns",
  costUsd: "cost_usd",
  failure: "failure",
  tainted: "tainted",
  delegatedSessionId: "delegated_session_id",
  panelWriteCalls: "panel_write_calls",
};

const APPROVAL_COLUMNS: Record<keyof ApprovalRecord, string> = {
  id: "id",
  runId: "run_id",
  toolUseId: "tool_use_id",
  toolName: "tool_name",
  inputHash: "input_hash",
  tier: "tier",
  summary: "summary",
  status: "status",
  createdAt: "created_at",
  expiresAt: "expires_at",
  decidedAt: "decided_at",
  requestMessageId: "request_message_id",
  decidedByMessageId: "decided_by_message_id",
};

/** Chat context only counts a use of a term if its last use was longer ago than this. */
const VOCABULARY_CONTEXT_BUMP_MS = 12 * 60 * 60 * 1000;

/** Key of a term: lowercase, accent-free, no repeated spaces (it only merges spellings of the same term). */
export function vocabularyKey(term: string): string {
  return term.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function parseHeardAs(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** SQL value of a contract field (booleans and lists become a scalar column). */
function sqlValue(value: unknown): SqlInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return toInt(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  return value as SqlInputValue;
}

/** Builds `SET col = ?` only for the keys present in `patch` (column names come from the tables above). */
function setClause<T extends object>(
  patch: Partial<T>,
  columns: Record<keyof T & string, string>,
): { sql: string; params: SqlInputValue[] } {
  const parts: string[] = [];
  const params: SqlInputValue[] = [];
  for (const key of Object.keys(patch) as (keyof T & string)[]) {
    const column = columns[key];
    if (!column) continue;
    parts.push(`${column} = ?`);
    params.push(sqlValue(patch[key]));
  }
  return { sql: parts.join(", "), params };
}

export class SqliteAgentStore implements AgentStoreEx {
  readonly db: SqlDatabase;
  readonly inbox: InboxStoreEx;
  readonly ledger: OutboundLedger;
  readonly state: AgentStore["state"];
  readonly runs: RunsStoreEx;
  readonly mainSessions: MainSessionsStore;
  readonly trustedLog: TrustedLogStore;
  readonly voiceTranscripts: VoiceTranscriptStore;
  readonly vocabulary: VoiceVocabularyStore;
  readonly outbound: OutboundLookup;
  readonly conversation: ConversationStore;
  readonly topics: TopicStore;
  readonly approvals: AgentStore["approvals"];
  readonly backends: BackendStateStore;
  /** One row per channel with the session state (the `whatsapp` row is what `state` shows for the session fields). */
  readonly conversations: ChannelStores["conversations"];
  readonly channelMessages: ChannelStores["channelMessages"];
  readonly channelEvents: ChannelStores["channelEvents"];
  readonly channelFiles: ChannelStores["channelFiles"];
  private readonly clock: Clock;
  private readonly path: string;
  private closed = false;

  constructor(options: AgentStoreOptions) {
    this.clock = options.clock ?? systemClock;
    this.path = options.path;
    if (options.path !== ":memory:") {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
      // Create the file already with 0600 (no window with wide permissions).
      closeSync(openSync(options.path, "a", 0o600));
      chmodSync(options.path, 0o600);
    }
    this.db = openDatabase(options.path, {
      purpose: DbPurpose.Agent,
      ...(options.keyProvider ? { keyProvider: options.keyProvider } : {}),
    });
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
      // Read before the migrations create `agent_state`: an installation that already had it is backed up first.
      const existing =
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_state'").get() !==
        undefined;
      runMigrations(this.db, buildAgentMigrations(options.extraMigrations, options.laterMigrations));
      // A column added to `batch1` after the step already ran on an existing database (the versioned migration does not rerun).
      ensureBatch1Columns(this.db);
      ensurePanelWriteCallsColumn(this.db);
      this.restrictSidecarFiles();
      this.ensureMainSessions();
      ensureConversationTables(this.db, {
        path: this.path,
        ...(options.keyProvider ? { keyProvider: options.keyProvider } : {}),
        clock: this.clock,
        existing,
        ...(options.onBackupFailed ? { onBackupFailed: options.onBackupFailed } : {}),
      });
      ensureChannelFilesRecordedColumn(this.db);
      ensureChannelMessagesReplyTosColumn(this.db);
      ensureChannelMessagesAttentionColumn(this.db);
      ensureChannelMessagesFlagsColumn(this.db);
      ensureChannelMessagesOwnerRequestColumn(this.db);
      this.ensureTrustedLog();
      this.ensureVoiceTranscripts();
      this.ensureVocabulary();
      ensureBackendStateTables(this.db, { homeAccount: HOME_ACCOUNT_LABEL, now: this.clock.now() });
      this.conversation = new ConversationStore(this.db);
      this.topics = new TopicStore(this.db, this.clock);
      this.inbox = this.buildInbox();
      this.ledger = this.buildLedger();
      this.conversations = buildConversationStateStore(this.db, this.clock);
      this.channelMessages = buildChannelMessageStore(this.db);
      this.channelEvents = buildChannelEventStore(this.db);
      this.channelFiles = buildChannelFileStore(this.db);
      this.state = this.buildState();
      this.runs = this.buildRuns();
      this.approvals = this.buildApprovals();
      this.mainSessions = this.buildMainSessions();
      this.trustedLog = this.buildTrustedLog();
      this.voiceTranscripts = this.buildVoiceTranscripts();
      this.vocabulary = this.buildVocabulary();
      this.outbound = this.buildOutboundLookup();
      this.backends = this.buildBackends();
    } catch (error) {
      // Construction failed: close the handle so the descriptor does not leak.
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.db.isOpen) this.db.close();
  }

  sweepBoot(): BootSweep {
    const inbox = this.inbox.sweepInterrupted();
    const now = this.clock.now();
    const runs = Number(
      this.db
        .prepare("UPDATE agent_runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'")
        .run(now).changes,
    );
    const approvals = Number(
      this.db
        .prepare("UPDATE agent_approvals SET status = 'cancelled', decided_at = ? WHERE status = 'pending'")
        .run(now).changes,
    );
    return { inbox, runs, approvals };
  }

  prune(): number {
    const now = this.clock.now();
    const old = now - RETENTION.inboxRunsApprovalsMs;
    let removed = 0;
    removed += Number(this.db.prepare("DELETE FROM agent_inbox WHERE received_at < ?").run(old).changes);
    removed += Number(
      this.db
        .prepare(
          "DELETE FROM agent_run_tools WHERE run_id IN (SELECT run_id FROM agent_runs WHERE started_at < ?)",
        )
        .run(old).changes,
    );
    removed += Number(this.db.prepare("DELETE FROM agent_runs WHERE started_at < ?").run(old).changes);
    removed += Number(this.db.prepare("DELETE FROM agent_approvals WHERE created_at < ?").run(old).changes);
    removed += this.ledger.prune(RETENTION.ledgerMs);
    removed += Number(
      this.db.prepare("DELETE FROM trusted_log WHERE at < ?").run(now - RETENTION.trustedLogMs).changes,
    );
    removed += Number(
      this.db.prepare("DELETE FROM voice_transcripts WHERE at < ?").run(now - RETENTION.voiceTranscriptsMs)
        .changes,
    );
    removed += Number(
      this.db
        .prepare("DELETE FROM voice_transcript_attempts WHERE last_at < ?")
        .run(now - RETENTION.voiceTranscriptsMs).changes,
    );
    removed += this.pruneVocabulary(now);
    removed += this.conversation.prune(now);
    removed += this.channelEvents.prune(now - RETENTION.channelEventsMs);
    return removed;
  }

  // ---- repositories ---------------------------------------------------------------------------

  private restrictSidecarFiles(): void {
    if (this.path === ":memory:") return;
    for (const suffix of ["-wal", "-shm"]) {
      const file = `${this.path}${suffix}`;
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }

  private buildInbox(): InboxStoreEx {
    const db = this.db;
    const select = "SELECT * FROM agent_inbox";
    return {
      begin: (row) => {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO agent_inbox
             (message_id, chat_jid, seq, source, kind, msg_timestamp, received_at, status, reason, run_id, text_len)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.messageId,
            row.chatJid,
            row.seq,
            row.source,
            row.kind,
            row.msgTimestamp,
            row.receivedAt,
            row.status,
            sqlValue(row.reason),
            sqlValue(row.runId),
            sqlValue(row.textLen),
          );
        return Number(result.changes) > 0;
      },
      setStatus: (messageId, status, patch = {}) => {
        const { messageId: _id, chatJid: _chat, status: _status, ...rest } = patch;
        const extra = setClause<InboxRow>(rest, INBOX_COLUMNS);
        const sql = `UPDATE agent_inbox SET status = ?${extra.sql ? `, ${extra.sql}` : ""} WHERE message_id = ?`;
        db.prepare(sql).run(status, ...extra.params, messageId);
      },
      cursor: () => {
        const row = db.prepare("SELECT last_seq FROM agent_state WHERE id = 1").get() as Row | undefined;
        return Number(row?.last_seq ?? 0);
      },
      setCursor: (seq) => {
        // Never goes backwards: the greater value wins.
        db.prepare("UPDATE agent_state SET last_seq = MAX(last_seq, ?) WHERE id = 1").run(seq);
      },
      sweepInterrupted: () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const rows = (
            db
              .prepare(`${select} WHERE status IN ('running', 'queued') ORDER BY received_at, seq`)
              .all() as Row[]
          ).map(inboxFromRow);
          db.prepare(
            "UPDATE agent_inbox SET status = 'interrupted' WHERE status IN ('running', 'queued')",
          ).run();
          db.exec("COMMIT");
          return rows.map((row) => ({ ...row, status: "interrupted" as const }));
        } catch (error) {
          rollbackQuietly(db);
          throw error;
        }
      },
      get: (chatJid, messageId) => {
        const row = db.prepare(`${select} WHERE chat_jid = ? AND message_id = ?`).get(chatJid, messageId) as
          | Row
          | undefined;
        return row ? inboxFromRow(row) : null;
      },
      has: (chatJid, messageId) =>
        db
          .prepare("SELECT 1 AS x FROM agent_inbox WHERE chat_jid = ? AND message_id = ?")
          .get(chatJid, messageId) !== undefined,
      latestByStatus: (statuses, limit) => {
        if (statuses.length === 0) return [];
        const marks = statuses.map(() => "?").join(", ");
        return (
          db
            .prepare(`${select} WHERE status IN (${marks}) ORDER BY received_at DESC, seq DESC LIMIT ?`)
            .all(...statuses, limit) as Row[]
        ).map(inboxFromRow);
      },
      byRun: (runId) =>
        (db.prepare(`${select} WHERE run_id = ? ORDER BY received_at, seq`).all(runId) as Row[]).map(
          inboxFromRow,
        ),
      list: (limit) =>
        (db.prepare(`${select} ORDER BY received_at DESC, seq DESC LIMIT ?`).all(limit) as Row[]).map(
          inboxFromRow,
        ),
    };
  }

  private buildLedger(): OutboundLedger {
    const db = this.db;
    const clock = this.clock;
    return {
      // Idempotent per (chat, id): the first recorded purpose wins.
      register: (entry) => {
        // The output's target session is the only one the run touched (a daemon-observed fact), or nothing.
        const target = entry.runId ? this.conversation.singleTargetOfRun(entry.runId) : null;
        db.prepare(
          `INSERT OR IGNORE INTO agent_outbound
             (chat_jid, message_id, purpose, run_id, created_at, target_session, source_message_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          entry.chatJid,
          entry.messageId,
          entry.purpose as LedgerPurpose,
          sqlValue(entry.runId),
          clock.now(),
          sqlValue(target),
          sqlValue(entry.sourceMessageId ?? null),
        );
      },
      has: (chatJid, messageId) =>
        db
          .prepare("SELECT 1 AS x FROM agent_outbound WHERE chat_jid = ? AND message_id = ?")
          .get(chatJid, messageId) !== undefined,
      // `olderThanMs` is an AGE: removes whatever was recorded longer ago than that.
      prune: (olderThanMs) =>
        Number(
          db.prepare("DELETE FROM agent_outbound WHERE created_at < ?").run(clock.now() - olderThanMs)
            .changes,
        ),
    };
  }

  /** Reads `agent_outbound` (no migration: it only queries what already exists). */
  private buildOutboundLookup(): OutboundLookup {
    const db = this.db;
    const entry = (r: Row): OutboundEntry => ({
      chatJid: String(r.chat_jid),
      messageId: String(r.message_id),
      purpose: String(r.purpose),
      runId: r.run_id == null ? null : String(r.run_id),
      createdAt: Number(r.created_at),
    });
    const columns = "chat_jid, message_id, purpose, run_id, created_at";
    return {
      get: (chatJid, messageId) => {
        const r = db
          .prepare(`SELECT ${columns} FROM agent_outbound WHERE chat_jid = ? AND message_id = ?`)
          .get(chatJid, messageId) as Row | undefined;
        return r ? entry(r) : null;
      },
      listByRun: (chatJid, runId, purpose) =>
        (
          db
            .prepare(
              `SELECT ${columns} FROM agent_outbound WHERE chat_jid = ? AND run_id = ? AND purpose = ?
               ORDER BY created_at, message_id`,
            )
            .all(chatJid, runId, purpose) as Row[]
        ).map(entry),
    };
  }

  /**
   * Main sessions table. `IF NOT EXISTS` (not a migration) so already recorded versions do not shift;
   * on creation it inherits the current session from the state (a database from before this step).
   */
  private ensureMainSessions(): void {
    const existed = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'main_sessions'")
      .get();
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS main_sessions (session_id TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL) WITHOUT ROWID",
    );
    if (existed) return;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO main_sessions (session_id, first_seen_at) SELECT claude_session_id, ? FROM agent_state WHERE id = 1 AND claude_session_id IS NOT NULL",
      )
      .run(this.clock.now());
  }

  /** `IF NOT EXISTS` (not a migration), like `main_sessions`: it does not shift already recorded versions. */
  private ensureTrustedLog(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS trusted_log (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS trusted_log_at ON trusted_log (at)");
    // Which conversation an entry belongs to; what existed before is the WhatsApp conversation (the column default).
    const columns = this.db.prepare("PRAGMA table_info(trusted_log)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "conversation_id")) {
      this.db.exec("ALTER TABLE trusted_log ADD COLUMN conversation_id TEXT NOT NULL DEFAULT 'whatsapp'");
    }
  }

  /** `IF NOT EXISTS`, like `trusted_log` (it does not shift already recorded migration versions). */
  private ensureVoiceTranscripts(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS voice_transcripts (
         chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, raw_text TEXT NOT NULL, used_text TEXT NOT NULL,
         outcome TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (chat_jid, message_id)
       ) WITHOUT ROWID`,
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS voice_transcripts_at ON voice_transcripts (at)");
    // Transcription attempts without text (limit for automatic recovery, and media that expired).
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS voice_transcript_attempts (
         chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, attempts INTEGER NOT NULL, last_outcome TEXT NOT NULL,
         last_at INTEGER NOT NULL, PRIMARY KEY (chat_jid, message_id)
       ) WITHOUT ROWID`,
    );
  }

  /** `IF NOT EXISTS`, like `voice_transcripts` (it does not shift recorded migration versions). */
  private ensureVocabulary(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS voice_vocabulary (
         key TEXT PRIMARY KEY, term TEXT NOT NULL, uses INTEGER NOT NULL, first_at INTEGER NOT NULL,
         last_at INTEGER NOT NULL, heard_as TEXT NOT NULL DEFAULT '[]'
       ) WITHOUT ROWID`,
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS voice_vocabulary_last ON voice_vocabulary (last_at)");
  }

  private pruneVocabulary(now: number): number {
    let removed = Number(
      this.db.prepare("DELETE FROM voice_vocabulary WHERE last_at < ?").run(now - RETENTION.voiceVocabularyMs)
        .changes,
    );
    removed += Number(
      this.db
        .prepare(
          `DELETE FROM voice_vocabulary WHERE key NOT IN (
             SELECT key FROM voice_vocabulary ORDER BY uses DESC, last_at DESC LIMIT ?)`,
        )
        .run(VOICE_VOCABULARY_MAX_ROWS).changes,
    );
    return removed;
  }

  private buildVocabulary(): VoiceVocabularyStore {
    const db = this.db;
    return {
      touch: (entries) => {
        for (const entry of entries) {
          const key = vocabularyKey(entry.term);
          if (key === "") continue;
          const previous = db
            .prepare("SELECT heard_as, last_at FROM voice_vocabulary WHERE key = ?")
            .get(key) as Row | undefined;
          const known = parseHeardAs(previous?.heard_as);
          const heard = [...new Set([...(entry.heardAs ?? []), ...known])].slice(0, 4);
          // The owner's speech counts on every note; chat context only once per half day (the same recent message
          // is seen on every read and must not inflate the count).
          const bump =
            entry.source === "voice" ||
            !previous ||
            entry.at - Number(previous.last_at) >= VOCABULARY_CONTEXT_BUMP_MS;
          db.prepare(
            `INSERT INTO voice_vocabulary (key, term, uses, first_at, last_at, heard_as) VALUES (?, ?, 1, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET uses = uses + ?,
               term = CASE WHEN ? = 'voice' THEN excluded.term ELSE term END,
               last_at = MAX(last_at, excluded.last_at), heard_as = excluded.heard_as`,
          ).run(key, entry.term, entry.at, entry.at, JSON.stringify(heard), bump ? 1 : 0, entry.source);
        }
      },
      list: (limit) =>
        (
          db
            .prepare(
              "SELECT term, uses, first_at, last_at, heard_as FROM voice_vocabulary ORDER BY last_at DESC LIMIT ?",
            )
            .all(limit) as Row[]
        ).map((r) => ({
          term: String(r.term),
          uses: Number(r.uses),
          firstAt: Number(r.first_at),
          lastAt: Number(r.last_at),
          heardAs: parseHeardAs(r.heard_as),
        })),
      count: () => Number((db.prepare("SELECT COUNT(*) AS n FROM voice_vocabulary").get() as Row).n),
    };
  }

  private buildVoiceTranscripts(): VoiceTranscriptStore {
    const db = this.db;
    return {
      record: (entry) => {
        db.prepare(
          `INSERT OR REPLACE INTO voice_transcripts (chat_jid, message_id, raw_text, used_text, outcome, at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(entry.chatJid, entry.messageId, entry.rawText, entry.usedText, entry.outcome, entry.at);
      },
      get: (chatJid, messageId) => {
        const r = db
          .prepare("SELECT * FROM voice_transcripts WHERE chat_jid = ? AND message_id = ?")
          .get(chatJid, messageId) as Row | undefined;
        if (!r) return null;
        const outcome = String(r.outcome);
        return {
          chatJid: String(r.chat_jid),
          messageId: String(r.message_id),
          rawText: String(r.raw_text),
          usedText: String(r.used_text),
          outcome: (TRANSCRIPT_FIX_OUTCOMES as readonly string[]).includes(outcome)
            ? (outcome as TranscriptFixOutcome)
            : "failed",
          at: Number(r.at),
        };
      },
      noteAttempt: (entry) => {
        db.prepare(
          `INSERT INTO voice_transcript_attempts (chat_jid, message_id, attempts, last_outcome, last_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT (chat_jid, message_id) DO UPDATE SET attempts = attempts + 1, last_outcome = excluded.last_outcome,
             last_at = excluded.last_at`,
        ).run(entry.chatJid, entry.messageId, entry.outcome, entry.at);
      },
      attempts: (chatJid, messageId) => {
        const r = db
          .prepare("SELECT * FROM voice_transcript_attempts WHERE chat_jid = ? AND message_id = ?")
          .get(chatJid, messageId) as Row | undefined;
        if (!r) return null;
        const outcome = String(r.last_outcome);
        return {
          count: Number(r.attempts),
          lastOutcome: (VOICE_ATTEMPT_OUTCOMES as readonly string[]).includes(outcome)
            ? (outcome as VoiceAttemptOutcome)
            : "failed",
          lastAt: Number(r.last_at),
        };
      },
      missingTranscripts: (chatJid, since, until, limit) => {
        const rows = db
          .prepare(
            `SELECT i.* FROM agent_inbox i
             LEFT JOIN voice_transcripts v ON v.chat_jid = i.chat_jid AND v.message_id = i.message_id
             WHERE i.chat_jid = ? AND i.kind IN ('voice', 'audio') AND i.source = 'phone'
               AND i.received_at >= ? AND i.received_at <= ? AND v.message_id IS NULL
             ORDER BY i.received_at DESC LIMIT ?`,
          )
          .all(chatJid, since, until, limit) as Row[];
        return rows.map(inboxFromRow);
      },
    };
  }

  private buildTrustedLog(): TrustedLogStore {
    const db = this.db;
    return {
      add: (entry) => {
        db.prepare(
          "INSERT INTO trusted_log (kind, text, at, run_id, conversation_id) VALUES (?, ?, ?, ?, ?)",
        ).run(
          entry.kind,
          entry.text,
          entry.at,
          sqlValue(entry.runId),
          entry.conversationId ?? ChannelId.WhatsApp,
        );
      },
      // An assistant reply only passes if the run exists and finished well; a reply from a tainted run passes
      // marked (`tainted`), and whoever builds the prompt labels it as data and taints the run that receives it.
      recent: (since, limit, conversationId) =>
        (
          db
            .prepare(
              `SELECT t.kind AS kind, t.text AS text, t.at AS at, r.tainted AS tainted FROM trusted_log t
               LEFT JOIN agent_runs r ON r.run_id = t.run_id
               WHERE t.at >= ?
                 AND (t.kind != 'assistant' OR (r.run_id IS NOT NULL AND r.status = 'ok'))
                 AND (? IS NULL OR t.conversation_id = ?)
               ORDER BY t.at DESC, t.id DESC LIMIT ?`,
            )
            .all(since, conversationId ?? null, conversationId ?? null, limit) as Row[]
        )
          .map((r) => {
            const kind = String(r.kind);
            return {
              kind: (kind === "owner" || kind === "assistant" ? kind : "daemon") as TrustedLogKind,
              text: String(r.text),
              at: Number(r.at),
              ...(kind === "assistant" ? { tainted: Number(r.tainted) !== 0 } : {}),
            };
          })
          .reverse(),
    };
  }

  private buildMainSessions(): MainSessionsStore {
    const db = this.db;
    return {
      has: (sessionId) =>
        db.prepare("SELECT 1 FROM main_sessions WHERE session_id = ?").get(sessionId) !== undefined,
      list: () =>
        (db.prepare("SELECT session_id FROM main_sessions").all() as Row[]).map((r) => String(r.session_id)),
    };
  }

  private buildBackends(): BackendStateStore {
    const db = this.db;
    const clock = this.clock;
    // One transition = a single `UPDATE`, with the conditions in SQL; the row is born empty when the account has none yet.
    const touch = (ref: BackendAccountRef, now: number): void => {
      db.prepare(
        `INSERT INTO agent_backend_state (account, backend_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET backend_id = excluded.backend_id, updated_at = excluded.updated_at`,
      ).run(ref.account, ref.backendId, now);
    };
    return {
      get: (account) => {
        const row = db.prepare("SELECT * FROM agent_backend_state WHERE account = ?").get(account) as
          | Row
          | undefined;
        return row ? backendStateFromRow(row) : null;
      },
      list: () =>
        (db.prepare("SELECT * FROM agent_backend_state ORDER BY account").all() as Row[]).map(
          backendStateFromRow,
        ),
      recordSuccess: (ref, input) => {
        const now = clock.now();
        touch(ref, now);
        db.prepare(
          `UPDATE agent_backend_state SET
             last_answered_at = CASE WHEN ? THEN ? ELSE last_answered_at END,
             blocked_until = CASE WHEN blocked_at IS NULL OR blocked_at < ? THEN NULL ELSE blocked_until END,
             block_reason = CASE WHEN blocked_at IS NULL OR blocked_at < ? THEN NULL ELSE block_reason END,
             last_failure = CASE WHEN blocked_at IS NULL OR blocked_at < ? THEN NULL ELSE last_failure END,
             block_identity = CASE WHEN blocked_at IS NULL OR blocked_at < ? THEN NULL ELSE block_identity END,
             blocked_at = CASE WHEN blocked_at IS NULL OR blocked_at < ? THEN NULL ELSE blocked_at END
           WHERE account = ?`,
        ).run(
          input.answeredMain ? 1 : 0,
          now,
          input.startedAt,
          input.startedAt,
          input.startedAt,
          input.startedAt,
          input.startedAt,
          ref.account,
        );
      },
      recordBlock: (ref, block) => {
        const now = clock.now();
        touch(ref, now);
        db.prepare(
          `UPDATE agent_backend_state SET blocked_until = ?, block_reason = ?, blocked_at = ?, block_identity = ?,
             last_failure = ?
           WHERE account = ?`,
        ).run(block.until, block.reason, now, block.identity ?? null, block.failure, ref.account);
      },
      recordFailure: (ref, failure) => {
        touch(ref, clock.now());
        db.prepare("UPDATE agent_backend_state SET last_failure = ? WHERE account = ?").run(
          failure,
          ref.account,
        );
      },
      bindSession: (sessionId, account) => {
        const now = clock.now();
        db.prepare(
          `INSERT INTO agent_backend_sessions (session_id, account, recorded_at) VALUES (?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET account = excluded.account, recorded_at = excluded.recorded_at`,
        ).run(sessionId, account, now);
        db.prepare("DELETE FROM agent_backend_sessions WHERE recorded_at < ?").run(
          now - BACKEND_SESSION_TTL_MS,
        );
      },
      ownerOf: (sessionId) => {
        // An expired entry counts as absent at read time: pruning only runs on the next write.
        const row = db
          .prepare("SELECT account FROM agent_backend_sessions WHERE session_id = ? AND recorded_at >= ?")
          .get(sessionId, clock.now() - BACKEND_SESSION_TTL_MS) as Row | undefined;
        return row ? String(row.account) : null;
      },
    };
  }

  /**
   * `state` keeps the shape it always had. The session fields (`claudeSessionId`, turns, cost, persona, memory hash) are
   * the `whatsapp` conversation's and live in `conversations`; the pause, the cursor and the failure count are not
   * about a conversation and stay in `agent_state`.
   */
  private buildState(): AgentStore["state"] {
    const db = this.db;
    const conversations = this.conversations;
    const read = (): AgentState => {
      const r = db.prepare("SELECT * FROM agent_state WHERE id = 1").get() as Row;
      const session = conversations.get(ChannelId.WhatsApp);
      return {
        paused: Number(r.paused) === 1,
        pausedReason: r.paused_reason == null ? null : String(r.paused_reason),
        pausedAt: r.paused_at == null ? null : Number(r.paused_at),
        lastSeq: Number(r.last_seq),
        claudeSessionId: session?.claudeSessionId ?? null,
        sessionStartedAt: session?.sessionStartedAt ?? null,
        sessionTurns: session?.sessionTurns ?? 0,
        sessionLastTotalCost: session?.sessionLastTotalCost ?? 0,
        personaVersion: session?.personaVersion ?? Number(r.persona_version),
        memoryHashSent: session?.memoryHashSent ?? null,
        consecutiveFailures: Number(r.consecutive_failures),
      };
    };
    return {
      get: read,
      patch: (patch) => {
        const {
          lastSeq,
          claudeSessionId,
          sessionStartedAt,
          sessionTurns,
          sessionLastTotalCost,
          personaVersion,
          memoryHashSent,
          ...rest
        } = patch;
        const session: ConversationPatch = {
          ...(claudeSessionId !== undefined ? { claudeSessionId } : {}),
          ...(sessionStartedAt !== undefined ? { sessionStartedAt } : {}),
          ...(sessionTurns !== undefined ? { sessionTurns } : {}),
          ...(sessionLastTotalCost !== undefined ? { sessionLastTotalCost } : {}),
          ...(personaVersion !== undefined ? { personaVersion } : {}),
          ...(memoryHashSent !== undefined ? { memoryHashSent } : {}),
        };
        if (Object.keys(session).length > 0) conversations.patch(ChannelId.WhatsApp, session);
        const set = setClause<AgentState>(rest, STATE_COLUMNS);
        if (set.sql) db.prepare(`UPDATE agent_state SET ${set.sql} WHERE id = 1`).run(...set.params);
        // The cursor never goes backwards, not even through `patch`.
        if (lastSeq !== undefined)
          db.prepare("UPDATE agent_state SET last_seq = MAX(last_seq, ?) WHERE id = 1").run(lastSeq);
        return read();
      },
    };
  }

  private buildRuns(): RunsStoreEx {
    const db = this.db;
    return {
      insert: (run) => {
        db.prepare(
          `INSERT INTO agent_runs
           (run_id, trigger_kind, inbox_ids_json, started_at, ended_at, status, claude_session_id, model,
            num_turns, cost_usd, failure, tainted, delegated_session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          run.runId,
          run.triggerKind,
          JSON.stringify(run.inboxIds),
          run.startedAt,
          sqlValue(run.endedAt),
          run.status,
          sqlValue(run.claudeSessionId),
          sqlValue(run.model),
          sqlValue(run.numTurns),
          sqlValue(run.costUsd),
          sqlValue(run.failure),
          toInt(run.tainted),
          sqlValue(run.delegatedSessionId),
        );
      },
      update: (runId, patch) => {
        const { runId: _id, ...rest } = patch;
        const set = setClause<RunRecord>(rest, RUN_COLUMNS);
        if (!set.sql) return;
        db.prepare(`UPDATE agent_runs SET ${set.sql} WHERE run_id = ?`).run(...set.params, runId);
      },
      get: (runId) => {
        const row = db.prepare("SELECT * FROM agent_runs WHERE run_id = ?").get(runId) as Row | undefined;
        return row ? runFromRow(row) : null;
      },
      list: (limit) =>
        (
          db
            .prepare("SELECT * FROM agent_runs ORDER BY started_at DESC, rowid DESC LIMIT ?")
            .all(limit) as Row[]
        ).map(runFromRow),
      // A transcription correction or a continuity summary is not a request: it does not count toward the hourly ceiling
      // (its cost counts in the daily one).
      countSince: (since) =>
        Number(
          (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM agent_runs WHERE started_at >= ? AND trigger_kind NOT IN ('transcript_fix', 'context_summary', 'taint_judge')",
              )
              .get(since) as Row
          ).n,
        ),
      costSince: (since) =>
        Number(
          (
            db
              .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM agent_runs WHERE started_at >= ?")
              .get(since) as Row
          ).total,
        ),
      setTokenHash: (runId, tokenHash) => {
        db.prepare("UPDATE agent_runs SET token_hash = ? WHERE run_id = ?").run(tokenHash, runId);
      },
      listSince: (since, limit) =>
        (
          db
            .prepare(
              "SELECT * FROM agent_runs WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT ?",
            )
            .all(since, limit) as Row[]
        ).map(runFromRow),
      turnStatsBetween: (since, until) =>
        (
          db
            .prepare(
              `SELECT run_id, COALESCE(ended_at, started_at) AS at, trigger_kind, panel_write_calls FROM agent_runs
               WHERE COALESCE(ended_at, started_at) >= ? AND COALESCE(ended_at, started_at) < ? AND status != 'running'
                 AND trigger_kind NOT IN (${NON_TURN_TRIGGERS.map(() => "?").join(", ")})
               ORDER BY at, rowid`,
            )
            .all(since, until, ...NON_TURN_TRIGGERS) as Row[]
        ).map((r) => ({
          turnId: String(r.run_id),
          // The moment the reply was posted (the end of the run), which is what the batch windows of the panel hold.
          at: Number(r.at),
          channel: String(r.trigger_kind),
          panelWriteCalls: Number(r.panel_write_calls),
        })),
      toolsOf: (runId) =>
        (
          db
            .prepare(
              "SELECT n, at, tool_name, decision, summary FROM agent_run_tools WHERE run_id = ? ORDER BY n",
            )
            .all(runId) as Row[]
        ).map((r) => ({
          n: Number(r.n),
          at: Number(r.at),
          toolName: String(r.tool_name),
          decision: String(r.decision),
          summary: r.summary == null ? null : String(r.summary),
        })),
      replyPartsOf: (runId) =>
        Number(
          (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM agent_outbound WHERE run_id = ? AND purpose IN ('reply', 'voice_reply')",
              )
              .get(runId) as Row
          ).n,
        ),
      recordTool: (e) => {
        const next = Number(
          (
            db
              .prepare("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM agent_run_tools WHERE run_id = ?")
              .get(e.runId) as Row
          ).n,
        );
        db.prepare(
          `INSERT INTO agent_run_tools (run_id, n, at, tool_name, tier, decision, target, summary)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(e.runId, next, e.at, e.toolName, e.tier, e.decision, e.target, e.summary);
      },
    };
  }

  private buildApprovals(): AgentStore["approvals"] {
    const db = this.db;
    return {
      insert: (record, codeHash) => {
        db.prepare(
          `INSERT INTO agent_approvals
           (id, code_hash, run_id, tool_use_id, tool_name, input_hash, tier, summary, status, created_at,
            expires_at, decided_at, request_message_id, decided_by_message_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.id,
          codeHash,
          record.runId,
          record.toolUseId,
          record.toolName,
          record.inputHash,
          record.tier,
          record.summary,
          record.status,
          record.createdAt,
          record.expiresAt,
          sqlValue(record.decidedAt),
          sqlValue(record.requestMessageId),
          sqlValue(record.decidedByMessageId),
        );
      },
      update: (id, patch) => {
        const { id: _id, ...rest } = patch;
        const set = setClause<ApprovalRecord>(rest, APPROVAL_COLUMNS);
        if (!set.sql) return;
        db.prepare(`UPDATE agent_approvals SET ${set.sql} WHERE id = ?`).run(...set.params, id);
      },
      get: (id) => {
        const row = db.prepare("SELECT * FROM agent_approvals WHERE id = ?").get(id) as Row | undefined;
        return row ? approvalFromRow(row) : null;
      },
      listPending: () =>
        (
          db
            .prepare("SELECT * FROM agent_approvals WHERE status = 'pending' ORDER BY created_at, rowid")
            .all() as Row[]
        ).map(approvalFromRow),
      list: (limit) =>
        (
          db
            .prepare("SELECT * FROM agent_approvals ORDER BY created_at DESC, rowid DESC LIMIT ?")
            .all(limit) as Row[]
        ).map(approvalFromRow),
    };
  }
}
