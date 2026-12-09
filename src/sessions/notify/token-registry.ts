/**
 * Notify tokens, one per delegation. Same pattern as `RunTokenRegistry`: 32 random bytes, kept in memory only,
 * storing just the sha256 hash and comparing in constant time. Each token is valid for ONE delegation of ONE
 * session, for at most `maxCalls` calls, and dies with the run's process (plus a short grace period for the final
 * report). It is never printed or logged: the caller hands it over only in the `env` of the `wa-notify` server
 * in the 0600 `--mcp-config`.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface NotifyBinding {
  delegationId: string;
  sessionId: string;
  /** Sanitized name and 8-character code of the session: always shown together to the account owner. */
  sessionName: string;
  sessionCode: string;
  /** Assistant run that delegated (for correlation). */
  assistantRunId: string;
  depth: number;
}

export type TokenRedeemResult =
  | { ok: true; binding: NotifyBinding; usesLeft: number }
  | { ok: false; reason: "token_unknown" | "token_expired" | "token_exhausted"; binding?: NotifyBinding };

interface Entry {
  hash: Buffer;
  binding: NotifyBinding;
  usesLeft: number;
  /** `null` while the run's process is alive. */
  expiresAt: number | null;
  /** Moment the entry became a tombstone (only the hash stays, to tell expired from unknown). */
  tombstonedAt: number | null;
}

export interface NotifyTokenRegistryOptions {
  now: () => number;
  maxCalls: number;
  graceMs: number;
  /** Token generator (injectable in tests with a synthetic value). Default: 32 random bytes in hex. */
  generate?: () => string;
  /** How long a tombstone (hash of an expired token) is remembered. */
  tombstoneMs?: number;
}

const MAX_TOKEN_LENGTH = 256;
const DEFAULT_TOMBSTONE_MS = 24 * 3_600_000;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export class NotifyTokenRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly maxCalls: number;
  private readonly graceMs: number;
  private readonly tombstoneMs: number;
  private readonly generate: () => string;

  constructor(options: NotifyTokenRegistryOptions) {
    this.now = options.now;
    this.maxCalls = options.maxCalls;
    this.graceMs = options.graceMs;
    this.tombstoneMs = options.tombstoneMs ?? DEFAULT_TOMBSTONE_MS;
    this.generate = options.generate ?? (() => `wn_${randomBytes(32).toString("hex")}`);
  }

  /** Issues the delegation's token (replaces an earlier one for the same delegation). */
  issue(binding: NotifyBinding): string {
    this.purge();
    const token = this.generate();
    this.entries.set(binding.delegationId, {
      hash: sha256(token),
      binding: { ...binding },
      usesLeft: this.maxCalls,
      expiresAt: null,
      tombstonedAt: null,
    });
    return token;
  }

  /**
   * The run's process ended: the token stays valid for `graceMs` (final report) and then expires.
   * `graceMs: 0` revokes it immediately (`/cancel`, launch failure).
   */
  endRun(delegationId: string, graceMs: number = this.graceMs): void {
    const entry = this.entries.get(delegationId);
    if (!entry) return;
    const at = this.now() + Math.max(0, graceMs);
    entry.expiresAt = entry.expiresAt === null ? at : Math.min(entry.expiresAt, at);
  }

  /**
   * Checks and CONSUMES one call. Walks every entry without stopping at the first match (constant time with
   * respect to position). A call with a valid token spends one of the `maxCalls` whatever the later outcome
   * (rate limit, size, etc.), so the model does not keep insisting.
   */
  redeem(token: string): TokenRedeemResult {
    if (token === "" || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "token_unknown" };
    const candidate = sha256(token);
    let found: Entry | null = null;
    for (const entry of this.entries.values()) {
      if (timingSafeEqual(entry.hash, candidate)) found = entry;
    }
    if (!found) return { ok: false, reason: "token_unknown" };
    const now = this.now();
    if (found.expiresAt !== null && now >= found.expiresAt) {
      found.tombstonedAt ??= now;
      return { ok: false, reason: "token_expired", binding: found.binding };
    }
    if (found.usesLeft <= 0) return { ok: false, reason: "token_exhausted", binding: found.binding };
    found.usesLeft -= 1;
    return { ok: true, binding: found.binding, usesLeft: found.usesLeft };
  }

  /** How many tokens are still live (tombstones excluded). For diagnostics and tests only. */
  get liveCount(): number {
    const now = this.now();
    let n = 0;
    for (const e of this.entries.values()) if (e.expiresAt === null || now < e.expiresAt) n += 1;
    return n;
  }

  /** Forgets whatever expired more than `tombstoneMs` ago. */
  private purge(): void {
    const now = this.now();
    for (const [id, e] of this.entries) {
      if (e.expiresAt !== null && now >= e.expiresAt + this.tombstoneMs) this.entries.delete(id);
    }
  }
}
