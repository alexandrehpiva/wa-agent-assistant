/**
 * Group assistant constants: values repeated as text or numbers live here, never loose in the code. Pure: nothing
 * here reads disk or spawns a process.
 */

import { GROUP_CONFIG_LIMITS } from "../policy/group-assistant-config.js";

/** Signature of every message the assistant (and the scheduled routine) sends to the group. Never treated as a request. */
export const GROUP_REPLY_PREFIX = "🤖";

/** The model answers only this when the message is not addressed to the assistant (members talking to each other, for example). */
export const GROUP_SKIP_TOKEN = "[NO_REPLY]";

/** Stable reasons a group message does not become a request. */
export const GROUP_IGNORE_REASONS = [
  "not_group",
  "group_disabled",
  "unsupported_kind",
  "empty",
  "edited_or_deleted",
  "forwarded",
  "own_reply",
  "signature_prefix",
  "sender_not_allowed",
  "stale",
  "duplicate",
] as const;
export type GroupIgnoreReason = (typeof GROUP_IGNORE_REASONS)[number];

/** Outcome recorded for each accepted message. */
export const GROUP_OUTCOMES = [
  "claimed",
  "answered",
  "skipped",
  "failed",
  "over_limit",
  "suspended",
  "paused",
  /** Audio that could not be heard (failure, size or duration cap): the group was told and can repeat it. */
  "unheard",
  /**
   * The message was in progress when the engine stopped, was replaced by a new config, fell off the queue of a full
   * burst or the run was interrupted: nothing was answered and `replay` can reprocess it.
   */
  "interrupted",
] as const;
export type GroupOutcome = (typeof GROUP_OUTCOMES)[number];

/** Message kinds that become requests: text and voice notes or audio (transcribed by the daemon). */
export const GROUP_VOICE_KINDS: readonly string[] = ["voice", "audio"];

/** Outcomes `replay` can reprocess (nothing was answered and the message is not in progress). */
export const GROUP_REPLAYABLE_OUTCOMES: readonly GroupOutcome[] = [
  "failed",
  "over_limit",
  "suspended",
  "paused",
  "unheard",
  "interrupted",
];

/** Pages (of 200 messages) `replay` reads at most; beyond that the result says `truncated`. */
export const GROUP_REPLAY_MAX_PAGES = 10;
export const GROUP_REPLAY_PAGE_SIZE = 200;

/** Prefix of the browser screenshot id (becomes `<send_photo>` with this id in place of the URL). */
export const SCREENSHOT_PREFIX = "screenshot:";

/** Maximum messages in one `replay` (the CLI accepts fewer, never more). */
export const GROUP_REPLAY_MAX = GROUP_CONFIG_LIMITS.replayMax;

export const HOUR_MS = 3_600_000;

export const GROUP_LIMITS = {
  /** Silence that closes a burst, and the longest it can wait for more messages. */
  burstDebounceMs: 4_000,
  burstMaxWaitMs: 15_000,
  maxBurstMessages: 10,
  /** Voice notes transcribed per burst; the ones beyond that stay unheard (and the group is told). */
  maxVoicePerBurst: 4,
  /** Listing photos per reply, caption, and download time/size. */
  maxPhotosPerReply: 4,
  photoCaptionMaxChars: 200,
  photoFetchTimeoutMs: 15_000,
  photoMaxBytes: 10 * 1024 * 1024,
  photoMaxRedirects: 3,
  /** Longest side of the photo after downscaling (JPEG, no metadata). */
  photoMaxSidePx: 1600,
  photoResizeTimeoutMs: 20_000,
  /** A message older than this does not become a request (daemon down, history after re-linking). */
  maxRequestAgeMs: 5 * 60_000,
  /** Earlier group messages that go into the context, and the size caps. */
  historyMessages: 30,
  historyMaxChars: 12_000,
  messageMaxChars: 700,
  /** Context files: per file, in total, and how many the `*` wildcard can bring (the ones with the newest names). */
  fileMaxChars: 20_000,
  filesTotalMaxChars: 60_000,
  globMaxMatches: 3,
  /** Reply: size of each message and how many at most go out per request. */
  replyMaxPartChars: 1_500,
  replyMaxParts: 3,
  /** Consecutive failures that suspend the group, and for how long. */
  failuresToSuspend: 3,
  suspendMs: 15 * 60_000,
  /** How long the rows of already-seen messages stay in the database. */
  seenRetentionMs: 7 * 24 * HOUR_MS,
  /** How often maintenance (pruning the database and leftovers in `$TMPDIR`) runs while the daemon is up. */
  maintenanceIntervalMs: 6 * HOUR_MS,
} as const;

// ---- scheduling -----------------------------------------------------------------------------

/** Fixed prefix of the routines the assistant creates (its own is the only namespace it creates and deletes). */
export const SCHEDULE_ROUTINE_PREFIX = "group-search-";

/** Maximum fires per day of one routine (the base and its copies combined). */
export const MAX_DAILY_FIRES = 6;

/** How many member labels the schedule-change notice lists, and how the owner is called in it. */
export const SCHEDULE_NOTICE_MAX_LABELS = 5;
export const OWNER_LABEL = "you";

/** Operations the model can ask for; the daemon is the one that applies them. */
export const SCHEDULE_OPS = ["set_times", "add", "pause", "resume"] as const;
export type ScheduleOp = (typeof SCHEDULE_OPS)[number];

/** Stable reasons a scheduling request is refused. */
export const SCHEDULE_DENIALS = [
  "routine_not_allowed",
  "invalid_time",
  "no_times",
  "too_many_per_day",
  "cron_not_simple",
  "template_missing",
  "nothing_to_change",
  "used_web",
  "amesh_failed",
  /** A step failed and so did the undo: the schedule may be half applied (the owner is told). */
  "partial",
] as const;
export type ScheduleDenial = (typeof SCHEDULE_DENIALS)[number];

/** Task kinds of an `amesh` routine. */
export const ROUTINE_TASK_KINDS = ["shell", "agent"] as const;

/** Maximum time of one `amesh` call. */
export const AMESH_TIMEOUT_MS = 20_000;

/** Scheduling request block in the model's reply: one JSON line per request. */
export const SCHEDULE_TAG = "schedule_request";

// ---- listing photos ----------------------------------------------------------------

/** Tag the model uses to ask for a photo; the daemon validates, downloads, downscales and sends it. */
export const PHOTO_TAG = "send_photo";

/** Accepted image types (also checked against the magic bytes). */
export const PHOTO_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoMime = (typeof PHOTO_MIME_TYPES)[number];

/** Stable reasons a requested photo is not sent (audit). */
export const PHOTO_DENIALS = [
  "not_in_research",
  "over_reply_cap",
  "over_hour_cap",
  "photos_off",
  "fetch_blocked",
  "fetch_failed",
  "not_image",
  "too_large",
  "resize_failed",
  "send_failed",
  /** A `screenshot:<id>` this run did not produce. */
  "screenshot_unknown",
  /** Screenshot taken with the logged-in session: never goes to the group (it would show the owner's account data). */
  "logged_screenshot",
] as const;
export type PhotoDenial = (typeof PHOTO_DENIALS)[number];

// ---- browser, skills and logged-in session --------------------------------------------------

/** Tag the model uses to ask for a copy of the cookies of some sites; the owner approves with the authenticator code. */
export const SESSION_TAG = "browser_session_request";

export const BROWSER_SESSION_LIMITS = {
  /** Default and maximum duration of the logged-in session window. */
  defaultMinutes: 30,
  maxMinutes: 120,
  /** Code requests to the owner per group, per hour (approved or not). */
  requestsPerHour: 3,
  /** Size of the reason stated by the model that reaches the owner. */
  reasonMaxChars: 300,
} as const;

/** Stable reasons a session request does not become a window (audit and the sentence sent to the group). */
export const SESSION_DENIALS = [
  "browser_off",
  "used_web",
  "rate_limited",
  "invalid_request",
  "denied",
  "timeout",
  "unavailable",
  "busy",
  "no_default_browser",
  "no_cookies",
  "error",
] as const;
export type SessionDenial = (typeof SESSION_DENIALS)[number];
