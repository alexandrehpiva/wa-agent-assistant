/**
 * Conversation-thread tables, in `agent.sqlite`. `IF NOT EXISTS` (not a migration), like `main_sessions` and
 * `trusted_log`: it does not shift the versions already stored. Everything here is a fact the DAEMON observed (tool
 * result, database, owner text); never text written by the model. Retention is seven days.
 */
import type { SqlDatabase, SqlInputValue } from "../../core/sql.js";
import { isPlainAlias } from "./text.js";

/**
 * How the session became a target. `mentioned`: the daemon found the name in the owner's literal text before the run;
 * `notified`: the session woke the assistant with a notice (the wake run talks about it); `relayed`: the daemon
 * delivered the owner's literal words to its inbox, without a run.
 */
export type TargetKind = "searched" | "consulted" | "sent" | "inbox" | "mentioned" | "notified" | "relayed";
/**
 * How the target was decided. `unconfirmed` = the assistant chose and the owner did not confirm; `created` = the
 * session the run itself created in the owner's turn; `clean_choice` = the model chose in a clean run (no
 * third-party content), interpreting the owner's words; `model_choice` = the model chose in a tainted run (session
 * write); it never becomes the owner's last target.
 */
export type TargetHow =
  | "named"
  | "quote"
  | "anchor"
  | "confirmed"
  | "created"
  | "clean_choice"
  | "model_choice"
  | "unconfirmed";
export type DeliveryKind = "delegation" | "inbox";
/** `direct_run` = the daemon refused a direct execution and the assistant asks whether to run it directly; the model understands the answer and declares `ownerAskedDirectRun`. */
export type QuestionKind = "handoff" | "target" | "direct_run";

export interface TargetRow {
  id: number;
  at: number;
  runId: string | null;
  sessionId: string;
  name: string;
  kind: TargetKind;
  how: TargetHow;
}

export interface ActionRow {
  id: number;
  at: number;
  runId: string | null;
  text: string;
}

export interface DeliveryRow {
  id: string;
  at: number;
  runId: string | null;
  kind: DeliveryKind;
  sessionId: string;
  name: string;
  /** State known when recorded; the block refreshes it from the real source (delegation database, spool). */
  state: string;
}

export interface QuestionRow {
  id: number;
  at: number;
  runId: string | null;
  kind: QuestionKind;
  /** Fixed text built by the daemon. */
  text: string;
  /** Delegation waiting for the owner (`handoff`). */
  refId: string | null;
  candidates: SessionRefLite[];
  /** Owner phrase that matched no session (`target`); becomes a nickname if he confirms. */
  phrase: string | null;
  open: boolean;
}

export interface SessionRefLite {
  id: string;
  name: string;
}

export interface OutboundInfo {
  chatJid: string;
  messageId: string;
  purpose: string;
  runId: string | null;
  targetSession: string | null;
  /** Was the run that produced the output tainted? `null` = unknown (no run or unknown run). */
  runTainted: boolean | null;
  /** Owner message the output came from (the transcript echo points at the voice note); absent = none. */
  sourceMessageId?: string | null;
  /** Epoch ms of the record (all parts of a split reply are recorded together, before sending). */
  createdAt?: number;
}

/** Recorded output neighbouring another (same purpose and run, recorded in the same send). */
export interface OutboundSibling {
  messageId: string;
  createdAt: number;
}

export const CONVERSATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type Row = Record<string, SqlInputValue | undefined>;

export class ConversationStore {
  constructor(private readonly db: SqlDatabase) {
    db.exec(`
CREATE TABLE IF NOT EXISTS conversation_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, run_id TEXT, session_id TEXT NOT NULL,
  name TEXT NOT NULL, kind TEXT NOT NULL, how TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_targets_at ON conversation_targets (at);
CREATE INDEX IF NOT EXISTS conversation_targets_run ON conversation_targets (run_id);
CREATE TABLE IF NOT EXISTS conversation_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, run_id TEXT, text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_actions_at ON conversation_actions (at);
CREATE TABLE IF NOT EXISTS conversation_deliveries (
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, run_id TEXT, kind TEXT NOT NULL, session_id TEXT NOT NULL,
  name TEXT NOT NULL, state TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS conversation_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, run_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
  ref_id TEXT, candidates_json TEXT NOT NULL DEFAULT '[]', phrase TEXT, open INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS session_aliases (
  alias_norm TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (alias_norm, session_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS conversation_panel_origins (
  message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at INTEGER NOT NULL
) WITHOUT ROWID;
`);
    this.ensureColumn("agent_outbound", "target_session", "TEXT");
    // Transcript echo: the voice note it came from (links the echo parts to each other and to the note).
    this.ensureColumn("agent_outbound", "source_message_id", "TEXT");
    this.ensureColumn("trusted_log", "run_id", "TEXT");
    this.ensureColumn("session_aliases", "active", "INTEGER NOT NULL DEFAULT 1");
    this.deactivateUnusableAliases();
  }

  /**
   * Nicknames learned by the word heuristic (what came after "session" and was confirmed, source `owner_confirmed`
   * or `owner_named`) become inactive, because an active nickname now counts as a literal mention by the owner. The
   * ones the owner said in a sentence of their own (`owner_phrase`) and the ones saved by the tool stay. Nothing is
   * deleted; idempotent, runs on every open and only looks at active rows. With nothing to deactivate it does not
   * even ask for the write lock: another process writing does not block opening.
   */
  deactivateUnusableAliases(): number {
    const pending = this.db
      .prepare(
        "SELECT 1 FROM session_aliases WHERE active = 1 AND source IN ('owner_confirmed', 'owner_named') LIMIT 1",
      )
      .get();
    if (pending === undefined) return 0;
    return Number(
      this.db
        .prepare(
          "UPDATE session_aliases SET active = 0 WHERE active = 1 AND source IN ('owner_confirmed', 'owner_named')",
        )
        .run().changes,
    );
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) return;
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  // ---- targets ----------------------------------------------------------------------------------

  addTarget(entry: Omit<TargetRow, "id">): void {
    this.db
      .prepare(
        "INSERT INTO conversation_targets (at, run_id, session_id, name, kind, how) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(entry.at, entry.runId, entry.sessionId, entry.name, entry.kind, entry.how);
  }

  /** Recent targets, newest first. */
  recentTargets(since: number, limit: number): TargetRow[] {
    return (
      this.db
        .prepare("SELECT * FROM conversation_targets WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?")
        .all(since, limit) as Row[]
    ).map(targetFrom);
  }

  /**
   * Targets the OWNER established, newest first: never `unconfirmed`; and from a tainted (or unknown) run only what
   * comes from the owner's words: the name the daemon took from the literal text (`mentioned`), the write whose basis
   * was the spoken name (`named`), or his choice on a daemon question (`confirmed`). Run taint does not erase a
   * target the owner defined; what the model chose alone stays out. `model_choice` (model choice in a tainted run)
   * never enters, even when the run row is still clean.
   */
  ownerTargets(since: number, limit: number): TargetRow[] {
    return (
      this.db
        .prepare(
          `SELECT t.* FROM conversation_targets t LEFT JOIN agent_runs r ON r.run_id = t.run_id
           WHERE t.at >= ? AND t.how NOT IN ('unconfirmed', 'model_choice')
             AND (t.kind IN ('mentioned', 'relayed') OR t.how IN ('named', 'confirmed')
                  OR (r.run_id IS NOT NULL AND r.tainted = 0))
           ORDER BY t.at DESC, t.id DESC LIMIT ?`,
        )
        .all(since, limit) as Row[]
    ).map(targetFrom);
  }

  /**
   * Names (distinct, in order of appearance) of the sessions this run READ (consult or search). A name the owner only
   * mentioned (`mentioned`) does not count; otherwise the ledger would claim "read the MCP session" with no reading.
   */
  sessionNamesOfRun(runId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM conversation_targets WHERE run_id = ? AND kind IN ('consulted', 'searched') ORDER BY at, id",
      )
      .all(runId) as Row[];
    return [...new Set(rows.map((r) => String(r.name)))];
  }

  /** Session touched by this run, only if it was ONE (otherwise `null`). Basis of the outputs' `target_session`. */
  singleTargetOfRun(runId: string): string | null {
    const rows = this.db
      .prepare("SELECT DISTINCT session_id FROM conversation_targets WHERE run_id = ?")
      .all(runId) as Row[];
    return rows.length === 1 ? String((rows[0] as Row).session_id) : null;
  }

  // ---- action ledger -------------------------------------------------------------------------

  addAction(entry: { at: number; runId: string | null; text: string }): void {
    this.db
      .prepare("INSERT INTO conversation_actions (at, run_id, text) VALUES (?, ?, ?)")
      .run(entry.at, entry.runId, entry.text);
  }

  recentActions(since: number, limit: number): ActionRow[] {
    return (
      this.db
        .prepare("SELECT * FROM conversation_actions WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?")
        .all(since, limit) as Row[]
    )
      .map((r) => ({
        id: Number(r.id),
        at: Number(r.at),
        runId: r.run_id == null ? null : String(r.run_id),
        text: String(r.text),
      }))
      .reverse();
  }

  // ---- deliveries -------------------------------------------------------------------------------

  upsertDelivery(entry: DeliveryRow): void {
    this.db
      .prepare(
        `INSERT INTO conversation_deliveries (id, at, run_id, kind, session_id, name, state)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state`,
      )
      .run(entry.id, entry.at, entry.runId, entry.kind, entry.sessionId, entry.name, entry.state);
  }

  setDeliveryState(id: string, state: string): void {
    this.db.prepare("UPDATE conversation_deliveries SET state = ? WHERE id = ?").run(state, id);
  }

  recentDeliveries(since: number, limit: number): DeliveryRow[] {
    return (
      this.db
        .prepare("SELECT * FROM conversation_deliveries WHERE at >= ? ORDER BY at DESC LIMIT ?")
        .all(since, limit) as Row[]
    ).map((r) => ({
      id: String(r.id),
      at: Number(r.at),
      runId: r.run_id == null ? null : String(r.run_id),
      kind: String(r.kind) as DeliveryKind,
      sessionId: String(r.session_id),
      name: String(r.name),
      state: String(r.state),
    }));
  }

  // ---- open questions to the owner ------------------------------------------------------------

  openQuestion(entry: Omit<QuestionRow, "id" | "open">): number {
    const result = this.db
      .prepare(
        "INSERT INTO conversation_questions (at, run_id, kind, text, ref_id, candidates_json, phrase) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        entry.at,
        entry.runId,
        entry.kind,
        entry.text,
        entry.refId,
        JSON.stringify(entry.candidates),
        entry.phrase,
      );
    return Number(result.lastInsertRowid);
  }

  closeQuestion(id: number): void {
    this.db.prepare("UPDATE conversation_questions SET open = 0 WHERE id = ?").run(id);
  }

  /** Closes the questions of this kind with this `ref_id`. */
  closeQuestionsByRef(kind: QuestionKind, refId: string): void {
    this.db
      .prepare("UPDATE conversation_questions SET open = 0 WHERE kind = ? AND ref_id = ?")
      .run(kind, refId);
  }

  openQuestions(since: number, kind?: QuestionKind): QuestionRow[] {
    const sql = `SELECT * FROM conversation_questions WHERE open = 1 AND at >= ?${kind ? " AND kind = ?" : ""} ORDER BY at DESC, id DESC`;
    const stmt = this.db.prepare(sql);
    const rows = (kind ? stmt.all(since, kind) : stmt.all(since)) as Row[];
    return rows.map(questionFrom);
  }

  // ---- last clean answer ------------------------------------------------------------------

  /**
   * The assistant's last answer to the owner, if it came from a clean run (finished `ok` and read no third parties)
   * and no other reply went out after it (basis for confirming an offer). `null` otherwise.
   */
  lastCleanAnswer(since: number): { text: string; at: number; runId: string } | null {
    try {
      const answer = this.db
        .prepare(
          `SELECT t.text, t.at, t.run_id FROM trusted_log t JOIN agent_runs r ON r.run_id = t.run_id
           WHERE t.kind = 'assistant' AND r.status = 'ok' AND r.tainted = 0 AND t.at >= ?
           ORDER BY t.at DESC, t.id DESC LIMIT 1`,
        )
        .get(since) as Row | undefined;
      if (!answer) return null;
      const latest = this.db
        .prepare("SELECT run_id FROM agent_outbound WHERE purpose = 'reply' ORDER BY created_at DESC LIMIT 1")
        .get() as Row | undefined;
      if (latest && latest.run_id != null && String(latest.run_id) !== String(answer.run_id)) return null;
      return { text: String(answer.text), at: Number(answer.at), runId: String(answer.run_id) };
    } catch {
      return null;
    }
  }

  // ---- nicknames -------------------------------------------------------------------------------

  addAlias(entry: { aliasNorm: string; sessionId: string; source: string; at: number }): void {
    if (!isPlainAlias(entry.aliasNorm)) return;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO session_aliases (alias_norm, session_id, source, at, active) VALUES (?, ?, ?, ?, 1)",
      )
      .run(entry.aliasNorm, entry.sessionId.toLowerCase(), entry.source, entry.at);
  }

  sessionsOfAlias(aliasNorm: string): string[] {
    if (!isPlainAlias(aliasNorm)) return [];
    return (
      this.db
        .prepare("SELECT session_id FROM session_aliases WHERE alias_norm = ? AND active = 1")
        .all(aliasNorm) as Row[]
    ).map((r) => String(r.session_id));
  }

  aliasesOfSession(sessionId: string): string[] {
    return (
      this.db
        .prepare("SELECT alias_norm FROM session_aliases WHERE session_id = ? AND active = 1")
        .all(sessionId.toLowerCase()) as Row[]
    )
      .map((r) => String(r.alias_norm))
      .filter(isPlainAlias);
  }

  // ---- recorded output -----------------------------------------------------------------------

  /** Stores, on the already recorded output, the target session of the run that produced it (only if the run touched one). */
  setOutboundTarget(chatJid: string, messageId: string, targetSession: string): void {
    this.db
      .prepare("UPDATE agent_outbound SET target_session = ? WHERE chat_jid = ? AND message_id = ?")
      .run(targetSession, chatJid, messageId);
  }

  /**
   * Provenance of a message the assistant put in the panel chat: the session whose report it relays. The panel keeps
   * its own message ids (no WhatsApp ledger row), so the daemon records the origin here, at delivery time.
   */
  setPanelOrigin(messageId: string, sessionId: string, at: number): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO conversation_panel_origins (message_id, session_id, at) VALUES (?, ?, ?)",
      )
      .run(messageId, sessionId.toLowerCase(), at);
  }

  /** The session a panel chat message relays, as recorded by the daemon, or `null`. */
  panelOrigin(messageId: string): string | null {
    const r = this.db
      .prepare("SELECT session_id FROM conversation_panel_origins WHERE message_id = ?")
      .get(messageId) as Row | undefined;
    return r ? String(r.session_id) : null;
  }

  /** The assistant output with this id, with the taint state of the run that produced it. */
  outbound(chatJid: string, messageId: string): OutboundInfo | null {
    const r = this.db
      .prepare(
        `SELECT o.chat_jid, o.message_id, o.purpose, o.run_id, o.target_session, o.source_message_id, o.created_at,
                r.tainted AS run_tainted
         FROM agent_outbound o LEFT JOIN agent_runs r ON r.run_id = o.run_id
         WHERE o.chat_jid = ? AND o.message_id = ?`,
      )
      .get(chatJid, messageId) as Row | undefined;
    if (!r) return null;
    return {
      chatJid: String(r.chat_jid),
      messageId: String(r.message_id),
      purpose: String(r.purpose),
      runId: r.run_id == null ? null : String(r.run_id),
      targetSession: r.target_session == null ? null : String(r.target_session),
      runTainted: r.run_tainted == null ? null : Number(r.run_tainted) === 1,
      sourceMessageId: r.source_message_id == null ? null : String(r.source_message_id),
      createdAt: Number(r.created_at),
    };
  }

  /**
   * Outputs recorded in the same send as this one: same purpose, same run (or both without a run) and, when the
   * output has a source note, the same note; always recorded within `windowMs` of it (a second echo of the same
   * note, sent later, is another send). This is how the daemon finds the other parts of a message that `splitReply`
   * split (each text's `(i/n)` marker gives the order; whoever joins checks it). Includes the output itself.
   */
  outboundSiblings(chatJid: string, messageId: string, windowMs: number): OutboundSibling[] {
    const base = this.outbound(chatJid, messageId);
    if (!base || base.createdAt === undefined) return [];
    const rows = (
      base.sourceMessageId
        ? this.db
            .prepare(
              `SELECT message_id, created_at FROM agent_outbound
               WHERE chat_jid = ? AND purpose = ? AND source_message_id = ? AND created_at BETWEEN ? AND ?
               ORDER BY created_at, message_id`,
            )
            .all(
              chatJid,
              base.purpose,
              base.sourceMessageId,
              base.createdAt - windowMs,
              base.createdAt + windowMs,
            )
        : this.db
            .prepare(
              `SELECT message_id, created_at FROM agent_outbound
               WHERE chat_jid = ? AND purpose = ? AND run_id IS ? AND created_at BETWEEN ? AND ?
               ORDER BY created_at, message_id`,
            )
            .all(chatJid, base.purpose, base.runId, base.createdAt - windowMs, base.createdAt + windowMs)
    ) as Row[];
    return rows.map((r) => ({ messageId: String(r.message_id), createdAt: Number(r.created_at) }));
  }

  /** Recorded name of a session touched by a run (the most recent), or `null`. */
  targetNameOfRun(runId: string, sessionId: string): string | null {
    const r = this.db
      .prepare(
        "SELECT name FROM conversation_targets WHERE run_id = ? AND session_id = ? ORDER BY at DESC, id DESC LIMIT 1",
      )
      .get(runId, sessionId) as Row | undefined;
    return r ? String(r.name) : null;
  }

  /** The assistant's last reply to the owner recorded since `since` (the newest part, if split). */
  latestReply(since: number): (OutboundInfo & { createdAt: number }) | null {
    const r = this.db
      .prepare(
        `SELECT o.chat_jid, o.message_id, o.run_id, o.created_at, r.tainted AS run_tainted
         FROM agent_outbound o LEFT JOIN agent_runs r ON r.run_id = o.run_id
         WHERE o.purpose = 'reply' AND o.created_at >= ? ORDER BY o.created_at DESC LIMIT 1`,
      )
      .get(since) as Row | undefined;
    if (!r) return null;
    const info = this.outbound(String(r.chat_jid), String(r.message_id));
    return info ? { ...info, createdAt: Number(r.created_at) } : null;
  }

  /** Did the owner write anything after `at` (trusted record)? */
  ownerSpokeSince(at: number): boolean {
    try {
      return (
        this.db.prepare("SELECT 1 FROM trusted_log WHERE kind = 'owner' AND at > ? LIMIT 1").get(at) !==
        undefined
      );
    } catch {
      return true;
    }
  }

  prune(now: number): number {
    const old = now - CONVERSATION_RETENTION_MS;
    let removed = 0;
    for (const table of [
      "conversation_targets",
      "conversation_actions",
      "conversation_deliveries",
      "conversation_questions",
      "session_aliases",
      "conversation_panel_origins",
    ]) {
      removed += Number(this.db.prepare(`DELETE FROM ${table} WHERE at < ?`).run(old).changes);
    }
    return removed;
  }
}

function targetFrom(r: Row): TargetRow {
  return {
    id: Number(r.id),
    at: Number(r.at),
    runId: r.run_id == null ? null : String(r.run_id),
    sessionId: String(r.session_id),
    name: String(r.name),
    kind: String(r.kind) as TargetKind,
    how: String(r.how) as TargetHow,
  };
}

function questionFrom(r: Row): QuestionRow {
  let candidates: SessionRefLite[] = [];
  try {
    const parsed: unknown = JSON.parse(String(r.candidates_json));
    if (Array.isArray(parsed)) {
      candidates = parsed.filter(
        (c): c is SessionRefLite =>
          typeof c === "object" &&
          c !== null &&
          typeof (c as SessionRefLite).id === "string" &&
          typeof (c as SessionRefLite).name === "string",
      );
    }
  } catch {
    candidates = [];
  }
  return {
    id: Number(r.id),
    at: Number(r.at),
    runId: r.run_id == null ? null : String(r.run_id),
    kind: String(r.kind) as QuestionKind,
    text: String(r.text),
    refId: r.ref_id == null ? null : String(r.ref_id),
    candidates,
    phrase: r.phrase == null ? null : String(r.phrase),
    open: Number(r.open) === 1,
  };
}
