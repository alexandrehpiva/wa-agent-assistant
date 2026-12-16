/**
 * Configuration and vocabulary of the session notice (`notify`).
 * The default values live here; the service always receives a complete `NotifyConfig`.
 */

/** How the notice reaches the account owner: only the deterministic relay, or also an assistant run. */
export const NOTIFY_WAKE_MODES = ["relay", "relay_and_assistant"] as const;
export type NotifyWakeMode = (typeof NOTIFY_WAKE_MODES)[number];

export interface NotifyConfig {
  enabled: boolean;
  wake: NotifyWakeMode;
  /** `progress` exists in the schema but is off by default (only questions and final reports are wanted). */
  progressEnabled: boolean;
  /** Maximum accepted text length (characters). */
  maxChars: number;
  /** Excerpt sent to the owner's chat (characters). */
  excerptChars: number;
  /** Excerpt stored in `open_session_questions` and shown to the main assistant. */
  questionExcerptChars: number;
  /** Calls accepted per token (one question or report plus two spare). */
  maxCallsPerToken: number;
  /** Grace period after the run's process ends, so the final report can still get through. */
  tokenGraceMs: number;
  /** Notices per session per hour and in total per hour. */
  perSessionPerHour: number;
  globalPerHour: number;
  /** `progress` (when enabled): one per session in this interval. */
  progressIntervalMs: number;
  /** At most one assistant run per session in this interval; the rest go out through the relay only. */
  wakeIntervalMs: number;
  maxWakesPerHour: number;
  /** Maximum delegation depth (owner = 1; a delegation born from a wake = parent + 1). */
  maxDepth: number;
  /** With no wake answer in this period, the daemon sends the deterministic relay. */
  wakeFallbackMs: number;
  /** An unanswered question closes after this. */
  questionTtlMs: number;
}

const HOUR_MS = 3_600_000;

export const DEFAULT_NOTIFY_CONFIG: NotifyConfig = {
  enabled: true,
  wake: "relay_and_assistant",
  progressEnabled: false,
  // Same ceiling as the inbox: a long final report must fit whole.
  maxChars: 20_000,
  // The relay to the owner goes out whole: a short cut-off dropped most final reports.
  excerptChars: 20_000,
  // A small excerpt cut a session's question halfway through its items and the assistant could not discuss the
  // rest with the owner; the latest question of each session now goes whole (up to `maxChars`).
  questionExcerptChars: 20_000,
  maxCallsPerToken: 3,
  tokenGraceMs: 60_000,
  // Low limits stalled a long conversation between the owner and a session. Assistant wakes keep their own
  // ceiling (`maxWakesPerHour`), so the cost does not rise with these.
  perSessionPerHour: 40,
  globalPerHour: 120,
  progressIntervalMs: 10 * 60_000,
  wakeIntervalMs: 10 * 60_000,
  maxWakesPerHour: 10,
  maxDepth: 2,
  wakeFallbackMs: 120_000,
  questionTtlMs: 24 * HOUR_MS,
};

export const HOUR_WINDOW_MS = HOUR_MS;

/** Denial reasons. Every denial is audited (metadata only) and counted for `wa doctor`. */
export const NOTIFY_DENIAL_REASONS = [
  "token_unknown",
  "token_expired",
  "token_exhausted",
  "session_mismatch",
  "disabled",
  "muted",
  "depth_exceeded",
  "invalid_kind",
  "kind_disabled",
  "empty_text",
  "text_too_long",
  "rate_limited_session",
  "rate_limited_global",
  "rate_limited_progress",
  /** Attachment refused (the clear message goes in the reply's `detail`). */
  "attachment_invalid",
  /** Temporary secret link (`--kind secret_link`): refused before anything is sent; `detail` says why. */
  "secret_link_disabled",
  "secret_link_invalid",
  "secret_link_host_not_allowed",
  "secret_link_ttl_invalid",
  "secret_link_send_failed",
] as const;
export type NotifyDenialReason = (typeof NOTIFY_DENIAL_REASONS)[number];

/** Depth of a new delegation: from the owner = 1; from a wake = the notice's depth plus 1. */
export function nextDelegationDepth(notifyingDepth: number | null): number {
  return notifyingDepth === null ? 1 : notifyingDepth + 1;
}

export function exceedsMaxDepth(depth: number, maxDepth: number): boolean {
  return depth > maxDepth;
}
