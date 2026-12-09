/**
 * Persistence of bypass unlocks over the `unlocks` and `unlock_requests` tables of `agent.sqlite`. Metadata
 * only: target, expiry, channel and timestamps. It never stores a typed confirmation code, a secret or model
 * text. Synchronous, like `node:sqlite`.
 */

import {
  UNLOCK_GRANT_CHANNELS,
  UNLOCK_TARGET_KINDS,
  type UnlockGrantChannel,
  type UnlockRecord,
  type UnlockTargetKind,
} from "../core/agent-ports.js";
import type { SqlDatabase, SqlInputValue } from "../core/sql.js";

export const UNLOCK_REQUEST_STATES = ["pending", "granted", "expired", "cancelled"] as const;
export type UnlockRequestState = (typeof UNLOCK_REQUEST_STATES)[number];

export interface UnlockRequestRecord {
  id: string;
  /** Short request code (4 characters), unique among the pending ones. */
  code: string;
  targetKind: UnlockTargetKind;
  targetId: string;
  requestedExpiresSec: number | null;
  state: UnlockRequestState;
  requestedAt: number;
  validUntil: number;
  requestedByRunId: string | null;
  requestMessageId: string | null;
  decidedAt: number | null;
}

export interface UnlockSelector {
  id?: string;
  /** Free text from the owner: matches the unlock id OR the target id (the CLI cannot tell which one was typed). */
  ref?: string;
  targetKind?: UnlockTargetKind;
  targetId?: string;
  all?: boolean;
}

type Row = Record<string, SqlInputValue | undefined>;

function oneOf<T extends string>(values: readonly T[], value: unknown, what: string): T {
  const found = values.find((v) => v === value);
  if (found === undefined) throw new Error(`unlocks: unexpected ${what} in the database`);
  return found;
}

function toUnlock(row: Row): UnlockRecord {
  return {
    id: String(row.id),
    targetKind: oneOf(UNLOCK_TARGET_KINDS, row.target_kind, "target_kind"),
    targetId: String(row.target_id),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    grantedAt: Number(row.granted_at),
    grantChannel: oneOf<UnlockGrantChannel>(UNLOCK_GRANT_CHANNELS, row.grant_channel, "grant_channel"),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
  };
}

function toRequest(row: Row): UnlockRequestRecord {
  const nullable = (v: SqlInputValue | undefined): string | null =>
    v === null || v === undefined ? null : String(v);
  return {
    id: String(row.id),
    code: String(row.code),
    targetKind: oneOf(UNLOCK_TARGET_KINDS, row.target_kind, "target_kind"),
    targetId: String(row.target_id),
    requestedExpiresSec:
      row.requested_expires_sec === null || row.requested_expires_sec === undefined
        ? null
        : Number(row.requested_expires_sec),
    state: oneOf(UNLOCK_REQUEST_STATES, row.state, "state"),
    requestedAt: Number(row.requested_at),
    validUntil: Number(row.valid_until),
    requestedByRunId: nullable(row.requested_by_run_id),
    requestMessageId: nullable(row.request_message_id),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
  };
}

export class SqliteUnlockStore {
  constructor(private readonly db: SqlDatabase) {}

  insert(record: UnlockRecord): void {
    this.db
      .prepare(
        `INSERT INTO unlocks (id, target_kind, target_id, expires_at, granted_at, grant_channel, inherit_children, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`,
      )
      .run(
        record.id,
        record.targetKind,
        record.targetId,
        record.expiresAt,
        record.grantedAt,
        record.grantChannel,
      );
  }

  get(id: string): UnlockRecord | null {
    const row = this.db.prepare("SELECT * FROM unlocks WHERE id = ?").get(id) as Row | undefined;
    return row ? toUnlock(row) : null;
  }

  /** Active unlock (not revoked and not expired) for the exact target; the most recent wins. */
  findActive(kind: UnlockTargetKind, targetId: string, now: number): UnlockRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM unlocks
         WHERE target_kind = ? AND target_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY granted_at DESC, rowid DESC LIMIT 1`,
      )
      .get(kind, targetId, now) as Row | undefined;
    return row ? toUnlock(row) : null;
  }

  listActive(now: number): UnlockRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM unlocks WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY granted_at ASC, rowid ASC`,
      )
      .all(now) as Row[];
    return rows.map(toUnlock);
  }

  /** Unlocks granted or revoked from `since` onwards (for the daemon state summary). */
  recentGrants(since: number): UnlockRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM unlocks WHERE granted_at >= ? OR (revoked_at IS NOT NULL AND revoked_at >= ?) ORDER BY granted_at ASC, rowid ASC",
      )
      .all(since, since) as Row[];
    return rows.map(toUnlock);
  }

  /** Marks the matching active unlocks as revoked; returns the affected rows (already with `revokedAt`). */
  revoke(selector: UnlockSelector, now: number): UnlockRecord[] {
    const where: string[] = ["revoked_at IS NULL"];
    const params: SqlInputValue[] = [];
    if (!selector.all) {
      if (selector.ref !== undefined) {
        where.push("(id = ? OR target_id = ?)");
        params.push(selector.ref, selector.ref);
      } else if (selector.id !== undefined) {
        where.push("id = ?");
        params.push(selector.id);
      } else if (selector.targetId !== undefined) {
        where.push("target_id = ?");
        params.push(selector.targetId);
        if (selector.targetKind !== undefined) {
          where.push("target_kind = ?");
          params.push(selector.targetKind);
        }
      } else {
        return [];
      }
    }
    const rows = this.db
      .prepare(`SELECT * FROM unlocks WHERE ${where.join(" AND ")}`)
      .all(...params) as Row[];
    const update = this.db.prepare("UPDATE unlocks SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
    const affected: UnlockRecord[] = [];
    for (const row of rows) {
      const record = toUnlock(row);
      if (Number(update.run(now, record.id).changes) > 0) affected.push({ ...record, revokedAt: now });
    }
    return affected;
  }

  /** Removes the expired, not yet revoked rows (startup and periodic sweep); returns what was removed. */
  dropExpired(now: number): UnlockRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM unlocks WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .all(now) as Row[];
    const del = this.db.prepare("DELETE FROM unlocks WHERE id = ?");
    for (const row of rows) del.run(String(row.id));
    return rows.map(toUnlock);
  }

  // ---- pending requests (used by the phone channel) ----

  insertRequest(request: UnlockRequestRecord): void {
    this.db
      .prepare(
        `INSERT INTO unlock_requests (id, code, target_kind, target_id, requested_expires_sec, state, requested_at,
           valid_until, requested_by_run_id, request_message_id, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        request.id,
        request.code,
        request.targetKind,
        request.targetId,
        request.requestedExpiresSec,
        request.state,
        request.requestedAt,
        request.validUntil,
        request.requestedByRunId,
        request.requestMessageId,
        request.decidedAt,
      );
  }

  getRequest(id: string): UnlockRequestRecord | null {
    const row = this.db.prepare("SELECT * FROM unlock_requests WHERE id = ?").get(id) as Row | undefined;
    return row ? toRequest(row) : null;
  }

  pendingRequests(now: number): UnlockRequestRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM unlock_requests WHERE state = 'pending' AND valid_until > ? ORDER BY requested_at ASC",
      )
      .all(now) as Row[];
    return rows.map(toRequest);
  }

  /** Requests closed without an unlock (expired or cancelled) from `since` onwards. */
  recentClosedRequests(since: number): UnlockRequestRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM unlock_requests WHERE state IN ('expired', 'cancelled') AND decided_at >= ? ORDER BY decided_at ASC",
      )
      .all(since) as Row[];
    return rows.map(toRequest);
  }

  /** Changes the state of a still pending request; `false` if it had already been decided (single use). */
  decideRequest(id: string, state: Exclude<UnlockRequestState, "pending">, now: number): boolean {
    const result = this.db
      .prepare("UPDATE unlock_requests SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, now, id);
    return Number(result.changes) > 0;
  }

  /** Expired pending requests become `expired`. */
  expireRequests(now: number): number {
    const result = this.db
      .prepare(
        "UPDATE unlock_requests SET state = 'expired', decided_at = ? WHERE state = 'pending' AND valid_until <= ?",
      )
      .run(now, now);
    return Number(result.changes);
  }
}
