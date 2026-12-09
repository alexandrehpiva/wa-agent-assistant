/** In-memory `NotifyStore`: for tests and for use without a database. */
import type { NotifyKind } from "../../core/agent-ports.js";
import type { NotifyStore, StoredNotification } from "./ports.js";

export class MemoryNotifyStore implements NotifyStore {
  private readonly rows = new Map<string, StoredNotification>();
  private readonly muted = new Set<string>();

  setMuted(sessionId: string, muted: boolean): void {
    if (muted) this.muted.add(sessionId);
    else this.muted.delete(sessionId);
  }

  isMuted(sessionId: string): boolean {
    return this.muted.has(sessionId);
  }

  findByIdempotency(delegationId: string, kind: NotifyKind, textSha256: string): StoredNotification | null {
    for (const r of this.rows.values()) {
      if (r.delegationId === delegationId && r.kind === kind && r.textSha256 === textSha256) return { ...r };
    }
    return null;
  }

  insert(n: StoredNotification): void {
    this.rows.set(n.id, { ...n });
  }

  get(id: string): StoredNotification | null {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  markRelayed(id: string, update: { messageId: string | null; at: number }): void {
    const row = this.rows.get(id);
    if (!row) return;
    row.state = "relayed";
    if (row.kind === "question") row.questionMessageId = update.messageId;
  }

  openQuestions(sinceMs: number): StoredNotification[] {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.kind === "question" && (r.state === "queued" || r.state === "relayed") && r.receivedAt >= sinceMs,
      )
      .map((r) => ({ ...r }));
  }

  latestForSession(sessionId: string, sinceMs: number): StoredNotification | null {
    const wanted = sessionId.toLowerCase();
    const rows = [...this.rows.values()]
      .filter((r) => r.sessionId.toLowerCase() === wanted && r.receivedAt >= sinceMs)
      .sort((a, b) => b.receivedAt - a.receivedAt);
    return rows[0] ? { ...rows[0] } : null;
  }

  expireQuestionsBefore(beforeMs: number): number {
    let n = 0;
    for (const r of this.rows.values()) {
      if (
        r.kind === "question" &&
        (r.state === "queued" || r.state === "relayed") &&
        r.receivedAt < beforeMs
      ) {
        r.state = "expired";
        n += 1;
      }
    }
    return n;
  }
}
