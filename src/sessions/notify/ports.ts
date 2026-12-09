/**
 * Ports of the session notice. The module runs against them (tests use fakes): the database, audit and log are
 * supplied by the integrator. Nothing here carries a token, an approval code or tool input.
 */
import type { NotifyKind, SessionNotification } from "../../core/agent-ports.js";
import type { NotifyDenialReason } from "./config.js";

export interface StoredNotification {
  id: string;
  delegationId: string;
  sessionId: string;
  sessionName: string;
  sessionCode: string;
  kind: NotifyKind;
  source: SessionNotification["source"];
  /** Session text, already stripped of control characters and redacted; shown in no log or audit line. */
  text: string;
  textSha256: string;
  state: SessionNotification["state"];
  assistantRunId: string;
  depth: number;
  questionMessageId: string | null;
  receivedAt: number;
}

export interface NotifyStore {
  /** Mute switch on the daemon side (`session_flags.notify_muted`); the text shown to the session is only a hint. */
  isMuted(sessionId: string): boolean;
  findByIdempotency(delegationId: string, kind: NotifyKind, textSha256: string): StoredNotification | null;
  insert(notification: StoredNotification): void;
  get(id: string): StoredNotification | null;
  markRelayed(id: string, update: { messageId: string | null; at: number }): void;
  /** Questions still open (state queued or relayed) received after `sinceMs`. */
  openQuestions(sinceMs: number): StoredNotification[];
  expireQuestionsBefore(beforeMs: number): number;
  /**
   * The most recent notice (any kind) that session `sessionId` sent since `sinceMs`, or `null`. The daemon
   * attaches it to the owner's message for that same session.
   */
  latestForSession(sessionId: string, sinceMs: number): StoredNotification | null;
}

/** Audit event with metadata only (never text, token or input). */
export interface NotifyAuditEvent {
  event: "notify_accepted" | "notify_duplicate" | "notify_denied";
  reason?: NotifyDenialReason;
  kind?: NotifyKind;
  /** Only the kind and size of each attachment; never name, path or content. */
  attachments?: { kind: string; sizeBytes: number }[];
  delegationId?: string;
  sessionId?: string;
  at: number;
}

export interface NotifyObserver {
  audit(event: NotifyAuditEvent): void;
  /** Log line with classes and ids only (no content). */
  log?(line: string): void;
}

/** `detail` text of the audit line: kind, reason and, if any, only the kind and size of the attachments. */
export function notifyAuditDetail(event: NotifyAuditEvent): string | null {
  const parts = [
    event.kind,
    event.reason,
    event.attachments && event.attachments.length > 0
      ? `attachments=${event.attachments.map((a) => `${a.kind}:${a.sizeBytes}`).join(",")}`
      : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" ") : null;
}
