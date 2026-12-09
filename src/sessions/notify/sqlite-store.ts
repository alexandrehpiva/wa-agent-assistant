/**
 * `NotifyStore` backed by the `session_notifications` and `session_flags` tables.
 * The session text lives only in the `text` column; no log or audit record repeats it.
 */

import type { NotifyKind } from "../../core/agent-ports.js";
import type { SqlDatabase } from "../../core/sql.js";
import type { NotifyStore, StoredNotification } from "./ports.js";

interface Row {
  id: string;
  delegation_id: string;
  session_id: string;
  name: string | null;
  code: string | null;
  kind: string;
  source: string;
  text: string;
  text_sha256: string;
  state: string;
  assistant_run_id: string | null;
  depth: number;
  question_message_id: string | null;
  received_at: number;
}

function toStored(r: Row): StoredNotification {
  return {
    id: r.id,
    delegationId: r.delegation_id,
    sessionId: r.session_id,
    sessionName: r.name ?? "",
    sessionCode: r.code ?? "",
    kind: r.kind as NotifyKind,
    source: r.source as StoredNotification["source"],
    text: r.text,
    textSha256: r.text_sha256,
    state: r.state as StoredNotification["state"],
    assistantRunId: r.assistant_run_id ?? "",
    depth: r.depth,
    questionMessageId: r.question_message_id,
    receivedAt: r.received_at,
  };
}

export class SqliteNotifyStore implements NotifyStore {
  constructor(private readonly db: SqlDatabase) {}

  isMuted(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT notify_muted AS m FROM session_flags WHERE session_id = ?")
      .get(sessionId) as { m: number } | undefined;
    return row?.m === 1;
  }

  setMuted(sessionId: string, muted: boolean, at: number): void {
    this.db
      .prepare(
        `INSERT INTO session_flags (session_id, notify_muted, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET notify_muted = excluded.notify_muted, updated_at = excluded.updated_at`,
      )
      .run(sessionId, muted ? 1 : 0, at);
  }

  findByIdempotency(delegationId: string, kind: NotifyKind, textSha256: string): StoredNotification | null {
    const row = this.db
      .prepare("SELECT * FROM session_notifications WHERE delegation_id = ? AND kind = ? AND text_sha256 = ?")
      .get(delegationId, kind, textSha256) as Row | undefined;
    return row ? toStored(row) : null;
  }

  insert(n: StoredNotification): void {
    this.db
      .prepare(
        `INSERT INTO session_notifications (id, delegation_id, session_id, name, code, kind, source, text, text_sha256,
           state, assistant_run_id, depth, question_message_id, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        n.id,
        n.delegationId,
        n.sessionId,
        n.sessionName,
        n.sessionCode,
        n.kind,
        n.source,
        n.text,
        n.textSha256,
        n.state,
        n.assistantRunId,
        n.depth,
        n.questionMessageId,
        n.receivedAt,
      );
  }

  get(id: string): StoredNotification | null {
    const row = this.db.prepare("SELECT * FROM session_notifications WHERE id = ?").get(id) as
      | Row
      | undefined;
    return row ? toStored(row) : null;
  }

  markRelayed(id: string, update: { messageId: string | null; at: number }): void {
    this.db
      .prepare(
        `UPDATE session_notifications SET state = 'relayed',
           question_message_id = CASE WHEN kind = 'question' THEN ? ELSE question_message_id END WHERE id = ?`,
      )
      .run(update.messageId, id);
  }

  /** The question was answered by the account owner (it leaves the open-questions block). */
  markAnswered(id: string): void {
    this.db.prepare("UPDATE session_notifications SET state = 'answered' WHERE id = ?").run(id);
  }

  openQuestions(sinceMs: number): StoredNotification[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_notifications WHERE kind = 'question' AND state IN ('queued', 'relayed')
           AND received_at >= ? ORDER BY received_at`,
      )
      .all(sinceMs) as unknown as Row[];
    return rows.map(toStored);
  }

  latestForSession(sessionId: string, sinceMs: number): StoredNotification | null {
    const row = this.db
      .prepare(
        `SELECT * FROM session_notifications WHERE lower(session_id) = lower(?) AND received_at >= ?
           ORDER BY received_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId, sinceMs) as unknown as Row | undefined;
    return row ? toStored(row) : null;
  }

  expireQuestionsBefore(beforeMs: number): number {
    const res = this.db
      .prepare(
        `UPDATE session_notifications SET state = 'expired'
           WHERE kind = 'question' AND state IN ('queued', 'relayed') AND received_at < ?`,
      )
      .run(beforeMs);
    return Number(res.changes);
  }
}
