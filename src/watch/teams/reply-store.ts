/**
 * Teams reply drafts waiting for the owner's OK, in `agent.sqlite`. One row per approval card: account, chat, owner
 * label, chat kind, the EXACT draft text (what the owner sees on the card is what goes out), the card message in the
 * self chat, deadline and state.
 *
 * Guarantees:
 * - the text only exists while the draft can still go out (`pending` or `sending`); on send, expiry, cancel or
 *   failure it is erased and only metadata stays (state, short outcome, error code);
 * - no third-party message is stored here: the draft is model output, and the text read from Teams stays in memory
 *   only;
 * - single send: `claimSend` turns `pending` into `sending` in a conditional UPDATE BEFORE calling the CLI; repeated
 *   replies, a restart in the middle or an expired card do not get past it. A `sending` found at start is never
 *   resent (`interruptedSends`): the result is uncertain and the owner is notified.
 *
 * Additive, idempotent migration (`IF NOT EXISTS`), at the end of `laterMigrations`.
 */
import { randomBytes } from "node:crypto";
import type { SqlDatabase, SqlRow } from "../../core/sql.js";

export const TEAMS_REPLY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS watch_teams_replies (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  account TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  label TEXT NOT NULL,
  chat_kind TEXT NOT NULL CHECK (chat_kind IN ('person', 'group')),
  draft_text TEXT,
  card_message_id TEXT NOT NULL,
  card_sent_at INTEGER,
  burst_first_at INTEGER NOT NULL,
  burst_last_at INTEGER NOT NULL,
  burst_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'cancelled', 'expired', 'failed')),
  outcome TEXT,
  error_code TEXT,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_watch_teams_replies_state ON watch_teams_replies (state, expires_at);
`;

/** Ensures the drafts table. Idempotent. */
export function ensureTeamsReplySchema(db: SqlDatabase): void {
  db.exec(TEAMS_REPLY_SCHEMA_SQL);
}

/** Migration step, at the end of `laterMigrations`. */
export const watchTeamsReplyMigration = {
  name: "watch-teams-reply",
  up(db: SqlDatabase): void {
    ensureTeamsReplySchema(db);
  },
};

export const TEAMS_REPLY_STATES = ["pending", "sending", "sent", "cancelled", "expired", "failed"] as const;
export type TeamsReplyState = (typeof TEAMS_REPLY_STATES)[number];

/** Short outcome, metadata only (why the state), never text. */
export const TEAMS_REPLY_OUTCOMES = {
  sent: "sent",
  declined: "declined",
  adjusted: "adjusted",
  expired: "expired",
  notApproved: "target_not_approved",
  refused: "refused",
  uncertain: "uncertain",
  interrupted: "interrupted",
  cardNotSent: "card_not_sent",
} as const;
export type TeamsReplyOutcome = (typeof TEAMS_REPLY_OUTCOMES)[keyof typeof TEAMS_REPLY_OUTCOMES];

export type TeamsChatKind = "person" | "group";

export interface TeamsReplyRow {
  id: string;
  jobId: string;
  jobName: string;
  account: string;
  chatId: string;
  label: string;
  kind: TeamsChatKind;
  /** Exact draft text; `null` after it was sent, expired, cancelled or failed. */
  draftText: string | null;
  cardMessageId: string;
  /** Time (epoch ms) at which WhatsApp recorded the card; `null` until the card send returns. */
  cardSentAt: number | null;
  burst: { firstAt: number; lastAt: number; count: number };
  createdAt: number;
  expiresAt: number;
  state: TeamsReplyState;
  outcome: TeamsReplyOutcome | null;
  errorCode: string | null;
}

export interface NewTeamsReply {
  jobId: string;
  jobName: string;
  account: string;
  chatId: string;
  label: string;
  kind: TeamsChatKind;
  draftText: string;
  cardMessageId: string;
  burst: { firstAt: number; lastAt: number; count: number };
  now: number;
  ttlMs: number;
}

/** Short draft id (`t` + 8 hex): it is the card id for the interpreter and the quote. */
function newDraftId(): string {
  return `t${randomBytes(4).toString("hex")}`;
}

function rowOf(r: SqlRow): TeamsReplyRow {
  return {
    id: String(r.id),
    jobId: String(r.job_id),
    jobName: String(r.job_name),
    account: String(r.account),
    chatId: String(r.chat_id),
    label: String(r.label),
    kind: r.chat_kind === "group" ? "group" : "person",
    draftText: typeof r.draft_text === "string" ? r.draft_text : null,
    cardMessageId: String(r.card_message_id),
    cardSentAt: typeof r.card_sent_at === "number" ? r.card_sent_at : null,
    burst: {
      firstAt: Number(r.burst_first_at),
      lastAt: Number(r.burst_last_at),
      count: Number(r.burst_count),
    },
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    state: String(r.state) as TeamsReplyState,
    outcome: typeof r.outcome === "string" ? (r.outcome as TeamsReplyOutcome) : null,
    errorCode: typeof r.error_code === "string" ? r.error_code : null,
  };
}

const changed = (result: { changes: number | bigint }): boolean => Number(result.changes) === 1;

export class SqliteTeamsReplyStore {
  constructor(private readonly db: SqlDatabase) {
    ensureTeamsReplySchema(db);
  }

  create(entry: NewTeamsReply): TeamsReplyRow {
    const id = newDraftId();
    this.db
      .prepare(
        `INSERT INTO watch_teams_replies (id, job_id, job_name, account, chat_id, label, chat_kind, draft_text,
           card_message_id, burst_first_at, burst_last_at, burst_count, created_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        id,
        entry.jobId,
        entry.jobName,
        entry.account,
        entry.chatId,
        entry.label,
        entry.kind,
        entry.draftText,
        entry.cardMessageId,
        entry.burst.firstAt,
        entry.burst.lastAt,
        entry.burst.count,
        entry.now,
        entry.now + entry.ttlMs,
      );
    return this.get(id) as TeamsReplyRow;
  }

  get(id: string): TeamsReplyRow | null {
    const row = this.db.prepare("SELECT * FROM watch_teams_replies WHERE id = ?").get(id);
    return row ? rowOf(row) : null;
  }

  /** The card reached the self chat (WhatsApp time). */
  markCardSent(id: string, sentAt: number): void {
    this.db.prepare("UPDATE watch_teams_replies SET card_sent_at = ? WHERE id = ?").run(sentAt, id);
  }

  /** Drafts that can still go out (pending and within the deadline), oldest first. */
  pending(now: number): TeamsReplyRow[] {
    return this.db
      .prepare(
        "SELECT * FROM watch_teams_replies WHERE state = 'pending' AND expires_at > ? ORDER BY created_at, id",
      )
      .all(now)
      .map(rowOf);
  }

  /** Pending drafts whose deadline has passed (to expire with a notice). */
  overdue(now: number): TeamsReplyRow[] {
    return this.db
      .prepare(
        "SELECT * FROM watch_teams_replies WHERE state = 'pending' AND expires_at <= ? ORDER BY created_at, id",
      )
      .all(now)
      .map(rowOf);
  }

  /**
   * Reserves the send: `pending` within the deadline becomes `sending`, in a single statement. Returns the exact text
   * only to the caller that reserved it; `null` = already sent, being sent, expired, cancelled or nonexistent (nothing
   * goes out).
   */
  claimSend(id: string, now: number): string | null {
    const claimed = changed(
      this.db
        .prepare(
          "UPDATE watch_teams_replies SET state = 'sending' WHERE id = ? AND state = 'pending' AND expires_at > ? AND draft_text IS NOT NULL",
        )
        .run(id, now),
    );
    if (!claimed) return null;
    return this.get(id)?.draftText ?? null;
  }

  /** The Teams CLI refused because the destination is not on the list: back to `pending` with the same text and deadline. */
  releaseSend(id: string, outcome: TeamsReplyOutcome): boolean {
    return changed(
      this.db
        .prepare(
          "UPDATE watch_teams_replies SET state = 'pending', outcome = ? WHERE id = ? AND state = 'sending'",
        )
        .run(outcome, id),
    );
  }

  /** Closes a reserved send (`sending`): sent or failed. The text is erased. */
  finishSend(
    id: string,
    state: "sent" | "failed",
    outcome: TeamsReplyOutcome,
    errorCode: string | null,
    now: number,
  ): boolean {
    return changed(
      this.db
        .prepare(
          "UPDATE watch_teams_replies SET state = ?, outcome = ?, error_code = ?, decided_at = ?, draft_text = NULL WHERE id = ? AND state = 'sending'",
        )
        .run(state, outcome, errorCode, now, id),
    );
  }

  /** Closes a still-pending draft (declined, adjusted, expired, card not sent). The text is erased. */
  closePending(
    id: string,
    state: "cancelled" | "expired" | "failed",
    outcome: TeamsReplyOutcome,
    now: number,
  ): boolean {
    return changed(
      this.db
        .prepare(
          "UPDATE watch_teams_replies SET state = ?, outcome = ?, decided_at = ?, draft_text = NULL WHERE id = ? AND state = 'pending'",
        )
        .run(state, outcome, now, id),
    );
  }

  /**
   * At start: every send that was `sending` (the daemon stopped in the middle) becomes `failed`/`interrupted`, without
   * text and without a retry. Returns the closed rows for the owner notice.
   */
  interruptedSends(now: number): TeamsReplyRow[] {
    const rows = this.db
      .prepare("SELECT * FROM watch_teams_replies WHERE state = 'sending' ORDER BY created_at, id")
      .all()
      .map(rowOf);
    return rows.filter((r) => this.finishSend(r.id, "failed", TEAMS_REPLY_OUTCOMES.interrupted, null, now));
  }
}
