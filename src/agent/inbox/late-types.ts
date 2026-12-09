/**
 * Types and limits of the recovery of owner messages that arrived late (daemon down or disconnected). They live in
 * their own file so the pipeline, the coordinator and the daemon can use them without an import cycle.
 */
import type { InboundCandidate } from "../../core/agent-ports.js";

/** Cap on late messages the assistant runs in one recovery turn; the rest are only listed. */
export const LATE_MAX_MESSAGES = 10;
/** Maximum age of a runnable late message (24 h); older ones are only listed. */
export const LATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** How many `skipped_stale` rows the daemon reads from the inbox when looking for late messages (far above the run cap). */
export const LATE_LOOKUP_ROWS = 200;
/** Excerpt of each message listed in the daemon notice. */
export const LATE_NOTICE_EXCERPT_CHARS = 60;
/** Window without new late messages that closes the batch (the driver does not expose the end of the offline history). */
export const LATE_QUIET_WINDOW_MS = 20_000;
/** Maximum wait for a pause in the batch, so a continuous stream does not postpone the recovery forever. */
export const LATE_MAX_WAIT_MS = 3 * 60_000;

/** Why a late message was NOT run (decided by structure, never by text). */
export enum LateSkipReason {
  /** Lone security code: never goes to the model nor is shown. */
  LoneCode = "lone_code",
  /** Slash command or approval reply (`yes CODE`): already expired. */
  Command = "command",
  /** Reply to a daemon card, gate or code request (quotes a daemon message, or is an option digit). */
  CardReply = "card_reply",
  /** Message from the daemon itself or the assistant, or forwarded: never an owner request. */
  NotOwnerRequest = "not_owner_request",
  /** Older than 24 h. */
  TooOld = "too_old",
  /** Above the cap of 10 messages (the 10 most recent are kept). */
  OverLimit = "over_limit",
  /** Message kind the assistant does not handle (or audio that is too large). */
  Unsupported = "unsupported",
}

export interface LateSkip {
  candidate: InboundCandidate;
  reason: LateSkipReason;
}

export interface LateRecoveryReport {
  /** How many messages went to the recovery turn. */
  ran: number;
  skipped: LateSkip[];
}

/** What the `ask` card (or `wa agent catch-up`) asks to recover. */
export interface LateRecoveryRequest {
  /** Exact ids (the ones the coordinator counted); absent = all late messages not yet processed. */
  ids?: readonly string[];
  /** Only those sent at or after this time (epoch ms). */
  since?: number;
  /** The turn only lists and asks (the card's "choose" option). */
  choose?: boolean;
}
