/**
 * Ephemeral secret messages: a message the daemon sends to the owner's OWN chat WITHOUT redaction (a one-time
 * login link) and deletes for everyone after a short time. The text is never stored anywhere; the ledger keeps
 * only ids and times, so the deletion survives a daemon restart.
 */

export const EPHEMERAL_SECRET_STATES = ["pending", "deleted", "failed"] as const;
export type EphemeralSecretState = (typeof EPHEMERAL_SECRET_STATES)[number];

/** Row of the ledger: ids, times and state, never text. */
export interface EphemeralSecretRow {
  chatJid: string;
  messageId: string;
  /** Session that asked for the message (an id, not a secret); `null` when unknown. */
  sessionId: string | null;
  createdAt: number;
  /** When the message must be deleted for everyone. */
  expiresAt: number;
  state: EphemeralSecretState;
  /** Deletion attempts so far. */
  attempts: number;
  /** When the next attempt is due (`null` before the first attempt and after the end). */
  nextAttemptAt: number | null;
  /** The owner was told (by an ordinary message) that the deletion failed. */
  ownerNotified: boolean;
}

export type NewEphemeralSecret = Pick<
  EphemeralSecretRow,
  "chatJid" | "messageId" | "sessionId" | "createdAt" | "expiresAt"
>;

/** Ledger of ephemeral secret messages (`SqliteStore` implements it). */
export interface EphemeralSecretLedger {
  /** Records the message (idempotent). Returns true when the row is new. */
  recordEphemeralSecret(entry: NewEphemeralSecret): boolean;
  hasEphemeralSecret(chatJid: string, messageId: string): boolean;
  getEphemeralSecret(chatJid: string, messageId: string): EphemeralSecretRow | null;
  updateEphemeralSecret(
    chatJid: string,
    messageId: string,
    patch: {
      state: EphemeralSecretState;
      attempts: number;
      nextAttemptAt: number | null;
      ownerNotified?: boolean;
    },
  ): void;
  /** Rows still to delete (`pending`) and rows whose failure the owner has not been told about yet. */
  listOpenEphemeralSecrets(): EphemeralSecretRow[];
  /** Forgets finished rows (deleted, or failed and notified) older than `beforeMs`. */
  purgeEphemeralSecretsBefore(beforeMs: number): number;
}

/** What `wa notify --kind secret_link` finally asks the daemon to send. */
export interface SecretLinkSendInput {
  /** Text already validated: URLs untouched, the rest redacted. */
  text: string;
  ttlMs: number;
  sessionId: string;
}

export interface SecretLinkSendResult {
  messageId: string;
  expiresAt: number;
  /** `dry_run`: nothing left the machine (the policy is in dry-run). */
  outcome: "sent" | "dry_run";
}

/**
 * Hosts a temporary secret link may point to by default: the tailnet (`*.ts.net` and the CGNAT range Tailscale
 * hands out) and the machine itself. Exact name or IPv4, `*.suffix` (subdomains only) or an IPv4 CIDR range.
 */
export const DEFAULT_SECRET_LINK_HOSTS: readonly string[] = [
  "*.ts.net",
  "127.0.0.1",
  "localhost",
  "100.64.0.0/10",
];
