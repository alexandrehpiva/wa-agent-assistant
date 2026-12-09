/**
 * Assistant watches: the owner asks the assistant to watch chats (people, groups) and, when someone writes and the
 * owner does not answer, to receive a notice or a suggested reply in their own chat. The types here are the contract
 * between the store, the trigger engine (deterministic, no model) and the actions.
 *
 * No message text is stored in the watch tables: only ids, `seq`, times and what the OWNER wrote (name, labels,
 * instructions, context sources).
 */

/**
 * Triggers, all decided by the daemon without a model:
 * - `inbound_quiet`: messages received, the chat goes quiet and the owner has not replied;
 * - `keyword`: like the previous one, but the burst only opens with a message that has one of the keywords;
 * - `unanswered`: a message went unanswered by the owner for N minutes or hours, once per message;
 * - `schedule`: a chat summary at a fixed time (cron), daily or weekly.
 */
export const WATCH_TRIGGERS = ["inbound_quiet", "keyword", "unanswered", "schedule"] as const;
export type WatchTrigger = (typeof WATCH_TRIGGERS)[number];

/**
 * Actions. None sends anything to third parties: all write only to the owner, in their own chat. `summarize` is the
 * action of the `schedule` trigger (model-grounded summary); `notify` on `schedule` is the fixed count, no model.
 */
export const WATCH_ACTIONS = ["notify", "suggest_reply", "summarize"] as const;
export type WatchAction = (typeof WATCH_ACTIONS)[number];

/** Valid actions per trigger. */
export const ACTIONS_BY_TRIGGER: Record<WatchTrigger, readonly WatchAction[]> = {
  inbound_quiet: ["notify", "suggest_reply"],
  keyword: ["notify", "suggest_reply"],
  unanswered: ["notify", "suggest_reply"],
  schedule: ["notify", "summarize"],
};

/**
 * Group filter: `mentions` = the burst only opens with a message that mentions the owner (by number, with "@", or
 * by name) or that replies to (quotes) one of their messages; `all` = any message. A person is always `all`.
 */
export const GROUP_MODES = ["mentions", "all"] as const;
export type GroupMode = (typeof GROUP_MODES)[number];

/** Trigger configuration (owner-written text, trusted). */
export interface TriggerConfig {
  /** `keyword`: words or phrases, compared without accents and case, as whole words. */
  keywords: string[];
  /** `unanswered`: time without a reply from the owner. */
  afterSec: number;
  /** `schedule`: 5-field cron expression ("0 18 * * 1-5"). */
  cron: string | null;
  /** `schedule`: IANA time zone; `null` = the machine's. */
  timeZone: string | null;
  /** Names the owner is called in groups, besides the account name ("Ali"). */
  mentionNames: string[];
  /** Group in `all` mode: minimum interval between two notices for the same group (the rest accumulates). */
  groupCooldownSec: number;
}

export const DEFAULT_TRIGGER_CONFIG: TriggerConfig = {
  keywords: [],
  afterSec: 3600,
  cron: null,
  timeZone: null,
  mentionNames: [],
  groupCooldownSec: 1800,
};

export const WATCH_STATES = ["active", "paused", "deleted"] as const;
export type WatchState = (typeof WATCH_STATES)[number];

export const WATCH_TARGET_KINDS = ["person", "group"] as const;
export type WatchTargetKind = (typeof WATCH_TARGET_KINDS)[number];

/** Who created it: the owner via chat (confirmed card) or via the CLI on the machine. */
export const WATCH_CREATORS = ["owner_chat", "owner_cli"] as const;
export type WatchCreator = (typeof WATCH_CREATORS)[number];

/** Outcome of a burst (one row per burst, `UNIQUE` per job, chat and last `seq`). */
export const FIRE_OUTCOMES = [
  /** Reserved, action in progress (becomes one of the outcomes below). */
  "pending",
  "notified",
  "suggested",
  /** The suggestion failed verification: the fixed notice with the explanation was sent instead. */
  "suggest_fallback",
  "skipped_owner_replied",
  "skipped_paused",
  "skipped_limit",
  /** Came due while the daemon was down, beyond the recovery window: folded into the single summary. */
  "stale_on_boot",
  /** Scheduled summary written by the model and verified. */
  "summarized",
  "failed",
] as const;
export type FireOutcome = (typeof FIRE_OUTCOMES)[number];

/** Window in which the watch may call the owner. Outside it the burst waits for the start of the next window. */
export interface ActiveWindow {
  /** Weekdays (0 = Sunday ... 6 = Saturday), local time of the machine. */
  days: number[];
  /** "HH:MM" start (inclusive) and end (exclusive). */
  from: string;
  to: string;
}

/** Read-only context bundle for the suggestion, chosen by the owner. */
export interface WatchContextSpec {
  /** Latest chat messages included (with sender). */
  messages: number;
  /** The owner's own earlier replies in that chat (tone). */
  ownerReplies: number;
  /** Claude Code sessions read from the end (`lastTurns`), by id. */
  sessions: string[];
  /** Files or folders (absolute) inside `assistant.sessions.roots`, read by the daemon. */
  paths: string[];
  /** Character cap for the session and file sources combined. */
  maxChars: number;
  /**
   * Teams chat watches only: the Claude Code session (id) that receives, through the inbox, the work request that
   * arrives in the chat, to prepare it and ask the owner before any reply. Absent or `null` = nothing is forwarded.
   * Only the owner sets it, from the terminal (`wa watch add|edit --work-session`).
   */
  workSession?: string | null;
}

export const DEFAULT_CONTEXT: WatchContextSpec = {
  messages: 20,
  ownerReplies: 8,
  sessions: [],
  paths: [],
  maxChars: 12_000,
};

export interface WatchJob {
  id: string;
  name: string;
  state: WatchState;
  trigger: WatchTrigger;
  triggerConfig: TriggerConfig;
  action: WatchAction;
  /** Minimum quiet time in the chat after the last received message. */
  debounceSec: number;
  /** Only acts if the owner has not replied within this time since the burst's first message. */
  ownerGraceSec: number;
  activeWindow: ActiveWindow | null;
  /** Owner text (trusted): tone, what not to say, context. */
  instructions: string;
  context: WatchContextSpec;
  maxPerHour: number;
  maxPerDay: number;
  consecutiveFailures: number;
  pausedReason: string | null;
  createdBy: WatchCreator;
  createdAt: number;
  updatedAt: number;
}

export interface WatchTarget {
  jobId: string;
  chatJid: string;
  /** Label chosen by the owner ("Bruno"), trusted. */
  label: string;
  kind: WatchTargetKind;
  /** Only matters for a group; a person is always `all`. */
  groupMode: GroupMode;
  confirmedAt: number;
}

/** Open burst of a chat in a job (what survives a restart). */
export interface ChatBurst {
  jobId: string;
  chatJid: string;
  firstSeq: number;
  lastSeq: number;
  firstAt: number;
  lastAt: number;
  count: number;
  dueAt: number;
  /** The burst already waited for the active window (the notice says so). */
  deferred: boolean;
}

export interface WatchFire {
  id: string;
  jobId: string;
  chatJid: string;
  fromSeq: number;
  toSeq: number;
  decidedAt: number;
  outcome: FireOutcome;
  runId: string | null;
}

/** Specification of a new watch, with targets already resolved and confirmed. */
export interface WatchSpec {
  name: string;
  /** Defaults to `inbound_quiet`. */
  trigger?: WatchTrigger;
  triggerConfig?: Partial<TriggerConfig>;
  action: WatchAction;
  debounceSec: number;
  ownerGraceSec: number;
  activeWindow: ActiveWindow | null;
  instructions: string;
  context: WatchContextSpec;
  maxPerHour: number;
  maxPerDay: number;
  /** Default `groupMode`: `mentions` for a group (noise), `all` for a person. */
  targets: { chatJid: string; label: string; kind: WatchTargetKind; groupMode?: GroupMode }[];
}

/** Defaults of a watch (3 min of quiet and 3 min without a reply). */
export const WATCH_DEFAULTS = {
  debounceSec: 180,
  ownerGraceSec: 180,
  maxPerHour: 10,
  maxPerDay: 60,
} as const;

/** Limits of any watch (the engine never accepts anything outside them). */
export const WATCH_LIMITS = {
  minDebounceSec: 30,
  maxDebounceSec: 6 * 3600,
  maxGraceSec: 24 * 3600,
  maxTargets: 10,
  maxPerHour: 30,
  maxPerDay: 200,
  maxInstructionsChars: 2000,
  maxNameChars: 40,
  maxLabelChars: 40,
  maxContextMessages: 60,
  maxOwnerReplies: 30,
  maxContextSessions: 3,
  maxContextPaths: 8,
  maxContextChars: 40_000,
  maxKeywords: 20,
  maxKeywordChars: 40,
  minAfterSec: 60,
  maxAfterSec: 7 * 24 * 3600,
  maxMentionNames: 5,
  maxGroupCooldownSec: 24 * 3600,
  /** Messages a scheduled summary reads from a chat (the most recent in the window). */
  maxDigestMessages: 100,
} as const;

/** Defaults of a Teams chat watch: the notice goes out as soon as the chat has been quiet for 30 s. */
export const TEAMS_WATCH_DEFAULTS = {
  debounceSec: 30,
  ownerGraceSec: 0,
  maxPerHour: 30,
  maxPerDay: 200,
  groupCooldownSec: 0,
} as const;
