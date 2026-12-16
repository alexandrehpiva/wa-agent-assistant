/**
 * Deletes, for everyone, the ephemeral secret messages the daemon sent to the owner's own chat (see
 * `core/ephemeral-secret.ts`). The schedule lives in the ledger (ids and times only), so a restart picks it up:
 * `resume()` re-arms every pending row, deleting at once the ones already overdue. A failed deletion is retried
 * with growing waits; when the attempts run out the state becomes `failed`, the audit log gets an alert line and
 * the owner is told by an ordinary message (which never carries the secret: the daemon does not have it).
 */
import type { Clock } from "../core/agent-ports.js";
import type { EphemeralSecretLedger, EphemeralSecretRow } from "../core/ephemeral-secret.js";
import { t } from "../i18n/index.js";

/** Waits between deletion attempts: about 52 minutes in total, then the owner is told. */
export const DEFAULT_EPHEMERAL_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000,
];
/** Finished rows are kept this long (they let a late redelivery of the message still be dropped). */
export const EPHEMERAL_RETENTION_MS = 30 * 86_400_000;

export type EphemeralSecretAuditEvent =
  | { event: "secret_link_deleted"; sessionId: string | null; attempts: number }
  | { event: "secret_link_delete_failed"; sessionId: string | null; attempts: number; final: boolean }
  | { event: "secret_link_owner_notified"; sessionId: string | null };

export interface EphemeralSecretReaperDeps {
  ledger: EphemeralSecretLedger;
  clock: Clock;
  /** Deletes the message for everyone in the own chat (`WaService.revokeOwnSelfMessage`). */
  revoke: (messageId: string) => Promise<unknown>;
  /** Ordinary message to the owner (no secret in it). */
  notifyOwner: (text: string) => Promise<unknown>;
  /** Audit with metadata only. */
  audit: (event: EphemeralSecretAuditEvent) => void;
  log?: (line: string) => void;
  retryDelaysMs?: readonly number[];
}

export interface EphemeralSecretReaper {
  /** Arms the deletion of a row already in the ledger. */
  schedule(row: EphemeralSecretRow): void;
  /** Re-arms every open row (startup, reconnection). Overdue rows are deleted at once. */
  resume(options?: { retryNow?: boolean }): void;
  /** Rows with a timer armed. */
  pendingCount(): number;
  dispose(): void;
}

const keyOf = (row: Pick<EphemeralSecretRow, "chatJid" | "messageId">): string =>
  `${row.chatJid}|${row.messageId}`;

export function createEphemeralSecretReaper(deps: EphemeralSecretReaperDeps): EphemeralSecretReaper {
  const delays = deps.retryDelaysMs ?? DEFAULT_EPHEMERAL_RETRY_DELAYS_MS;
  const timers = new Map<string, () => void>();
  const running = new Set<string>();

  function disarm(key: string): void {
    timers.get(key)?.();
    timers.delete(key);
  }

  function arm(row: EphemeralSecretRow, atMs: number): void {
    const key = keyOf(row);
    disarm(key);
    const wait = Math.max(0, atMs - deps.clock.now());
    timers.set(
      key,
      deps.clock.setTimer(() => {
        timers.delete(key);
        void attempt(row.chatJid, row.messageId);
      }, wait),
    );
  }

  async function tellOwner(row: EphemeralSecretRow): Promise<void> {
    const key = `notice|${keyOf(row)}`;
    if (running.has(key)) return;
    running.add(key);
    try {
      await deps.notifyOwner(t("sessionsNotify.secretLink.deleteFailedNotice"));
      deps.ledger.updateEphemeralSecret(row.chatJid, row.messageId, {
        state: "failed",
        attempts: row.attempts,
        nextAttemptAt: null,
        ownerNotified: true,
      });
      deps.audit({ event: "secret_link_owner_notified", sessionId: row.sessionId });
    } catch {
      // Not connected (or the send failed): the row stays `failed` and not notified, and `resume()` tries again.
      deps.log?.("secret link owner notice failed; will retry when WhatsApp reconnects");
    } finally {
      running.delete(key);
    }
  }

  async function attempt(chatJid: string, messageId: string): Promise<void> {
    const key = keyOf({ chatJid, messageId });
    if (running.has(key)) return;
    running.add(key);
    try {
      const row = deps.ledger.getEphemeralSecret(chatJid, messageId);
      if (row?.state !== "pending") return;
      const attempts = row.attempts + 1;
      try {
        await deps.revoke(messageId);
      } catch {
        const wait = delays[attempts - 1];
        const final = wait === undefined;
        deps.audit({ event: "secret_link_delete_failed", sessionId: row.sessionId, attempts, final });
        if (final) {
          deps.ledger.updateEphemeralSecret(chatJid, messageId, {
            state: "failed",
            attempts,
            nextAttemptAt: null,
          });
          await tellOwner({ ...row, state: "failed", attempts });
          return;
        }
        const next = deps.clock.now() + wait;
        deps.ledger.updateEphemeralSecret(chatJid, messageId, {
          state: "pending",
          attempts,
          nextAttemptAt: next,
        });
        arm({ ...row, attempts }, next);
        return;
      }
      deps.ledger.updateEphemeralSecret(chatJid, messageId, {
        state: "deleted",
        attempts,
        nextAttemptAt: null,
      });
      deps.audit({ event: "secret_link_deleted", sessionId: row.sessionId, attempts });
    } catch (error) {
      // The ledger itself failed: log the class only and try again later rather than lose the deletion.
      deps.log?.(
        `secret link deletion bookkeeping failed (${error instanceof Error ? error.name : "unknown"})`,
      );
      const row = deps.ledger.getEphemeralSecret(chatJid, messageId);
      if (row?.state === "pending") arm(row, deps.clock.now() + (delays[0] ?? 5_000));
    } finally {
      running.delete(key);
    }
  }

  return {
    schedule(row) {
      arm(row, row.nextAttemptAt ?? row.expiresAt);
    },
    resume(options = {}) {
      const now = deps.clock.now();
      try {
        deps.ledger.purgeEphemeralSecretsBefore(now - EPHEMERAL_RETENTION_MS);
      } catch {
        deps.log?.("secret link ledger purge failed");
      }
      for (const row of deps.ledger.listOpenEphemeralSecrets()) {
        const key = keyOf(row);
        if (row.state === "failed") {
          void tellOwner(row);
          continue;
        }
        if (timers.has(key) && !options.retryNow) continue;
        if (running.has(key)) continue;
        // A row that already failed once and waits for a retry goes now when WhatsApp just came back; a row that is
        // not due yet keeps its time (the message is never deleted before it expires).
        const due = options.retryNow && row.attempts > 0 ? now : (row.nextAttemptAt ?? row.expiresAt);
        arm(row, due);
      }
    },
    pendingCount: () => timers.size,
    dispose() {
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
}

export interface EphemeralSecretSenderDeps {
  wa: {
    selfJid(): string | null;
    sendSelfEphemeralText(input: {
      text: string;
      messageId: string;
      sessionId: string | null;
      expiresAt: number;
    }): Promise<{ id: string; outcome: "sent" | "dry_run" }>;
  };
  ledger: Pick<EphemeralSecretLedger, "getEphemeralSecret">;
  reaper: Pick<EphemeralSecretReaper, "schedule">;
  clock: Pick<Clock, "now">;
  newMessageId: () => string;
}

/**
 * Sends an ephemeral secret message and arms its deletion. When the send itself fails after the ledger row was
 * written, the deletion is armed anyway (the message may have reached WhatsApp before the error), and the error
 * goes back to the caller.
 */
export function createEphemeralSecretSender(deps: EphemeralSecretSenderDeps): (input: {
  text: string;
  ttlMs: number;
  sessionId: string;
}) => Promise<{
  messageId: string;
  expiresAt: number;
  outcome: "sent" | "dry_run";
}> {
  return async ({ text, ttlMs, sessionId }) => {
    const messageId = deps.newMessageId();
    const expiresAt = deps.clock.now() + ttlMs;
    const armDeletion = (): void => {
      const chatJid = deps.wa.selfJid();
      const row = chatJid ? deps.ledger.getEphemeralSecret(chatJid, messageId) : null;
      if (row) deps.reaper.schedule(row);
    };
    let result: { id: string; outcome: "sent" | "dry_run" };
    try {
      result = await deps.wa.sendSelfEphemeralText({ text, messageId, sessionId, expiresAt });
    } catch (error) {
      armDeletion();
      throw error;
    }
    if (result.outcome === "sent") armDeletion();
    return { messageId, expiresAt, outcome: result.outcome };
  };
}
