/**
 * `PolicyEngine`: security rules for agents (mode, allowlist, limits, jitter, dry-run).
 * Fails closed: when in doubt, it denies. Every denial names the `config.json` key to change.
 * The engine does NOT audit or send; the caller (WaService) records the audit entry.
 */
import {
  brazilLegacyVariant,
  isJid,
  jidKind,
  looksLikePhone,
  phoneDigits,
  stripDevice,
  USER_SERVER,
} from "../core/jid.js";
import type { Store } from "../core/store.js";
import type { JidKind, PolicyConfig, PolicyMode } from "../core/types.js";
import { WaError } from "../core/types.js";
import { modeAtLeast } from "./mode-order.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** An in-memory reservation that was never released expires on its own (avoids wedging the limit). */
const RESERVATION_TTL_MS = 120_000;

export type PolicyDenial =
  | { reason: "mode_too_low"; action: string; required: PolicyMode; current: PolicyMode }
  | { reason: "direct_send_in_draft"; action: string }
  | { reason: "allowlist_empty"; jid: string }
  | { reason: "not_allowlisted"; jid: string }
  | { reason: "groups_disabled"; jid: string }
  | { reason: "unsupported_jid"; jid: string; kind: JidKind }
  | { reason: "unresolved_lid"; jid: string };

/** Masks phone numbers in messages: `5511999999999@s.whatsapp.net` -> `5511****9999@s.whatsapp.net`. */
export function maskJid(jid: string): string {
  const at = jid.indexOf("@");
  const user = at < 0 ? jid : jid.slice(0, at);
  const server = at < 0 ? "" : jid.slice(at);
  if (user.length <= 8) return `${user.slice(0, 2)}****${server}`;
  return `${user.slice(0, 4)}****${user.slice(-4)}${server}`;
}

/** Denial text with the exact `config.json` key the owner must change. */
export function describeDenial(denial: PolicyDenial): string {
  switch (denial.reason) {
    case "mode_too_low":
      return `Action "${denial.action}" requires policy.mode "${denial.required}" or higher, but the current mode is "${denial.current}". The owner can change "policy.mode" in config.json (modes: readonly < interact < draft < send).`;
    case "direct_send_in_draft":
      return `Action "${denial.action}" sends directly, which is disabled in draft mode. Create a draft and have it confirmed, or the owner can set "policy.mode" to "send" in config.json.`;
    case "allowlist_empty":
      return `Recipient ${maskJid(denial.jid)} denied: "policy.allowedRecipients" in config.json is empty (fail closed). The owner must add the phone number or JID to that list.`;
    case "not_allowlisted":
      if (denial.jid.endsWith("@g.us"))
        return `Group ${maskJid(denial.jid)} is not in the list of allowed groups ("policy.allowedRecipients"). Every group must be added one by one with \`wa policy allow <group JID>\`, which asks the owner for the authenticator code. Nothing was sent.`;
      return `Recipient ${maskJid(denial.jid)} is not in "policy.allowedRecipients". The owner must add the phone number or JID to that list in config.json.`;
    case "groups_disabled":
      return `Group ${maskJid(denial.jid)} denied: groups are disabled. The owner can set "policy.allowGroups" to true in config.json (through the human gate); then every send to a group waits for his yes on WhatsApp ("policy.groupSendConfirmation" "always").`;
    case "unsupported_jid":
      return `Recipient ${maskJid(denial.jid)} denied: ${denial.kind} destinations are never allowed. Only user and group chats can be targeted.`;
    case "unresolved_lid":
      return `Recipient ${maskJid(denial.jid)} uses an anonymous @lid identifier that could not be matched to an allowlisted phone number. The owner can add this exact @lid JID, or the phone number once it is resolvable, to "policy.allowedRecipients" in config.json.`;
  }
}

/** Options of the recipient check. */
export interface RecipientCheckOptions {
  /** The caller asks the owner for a yes on this group send (card with the group and the exact content). */
  ownerConfirmsEach?: boolean;
}

/** Reservation of a send slot. Call `release()` when the send ends (success or failure). */
export interface SendSlot {
  release(): void;
}

interface Reservation {
  at: number;
  chatJid: string;
}

function canonicalJid(jid: string): string {
  const stripped = stripDevice(jid.trim().toLowerCase());
  return stripped.endsWith("@c.us") ? `${stripped.slice(0, -"@c.us".length)}@${USER_SERVER}` : stripped;
}

/**
 * Forms that an allowlist ENTRY admits: itself and, only if it has the 9th digit (13-digit Brazilian mobile),
 * the legacy form without the 9. The equivalence is one-way on purpose: the target is never expanded, so an
 * entry without the 9 does not admit a number with the 9 added.
 */
function allowedForms(jid: string): string[] {
  const canonical = canonicalJid(jid);
  if (jidKind(canonical) !== "user") return [canonical];
  const digits = canonical.slice(0, canonical.indexOf("@"));
  const legacy = brazilLegacyVariant(digits);
  return legacy ? [canonical, `${legacy}@${USER_SERVER}`] : [canonical];
}

function entryToJids(entry: string): string[] {
  const trimmed = entry.trim();
  if (trimmed.includes("@")) return isJid(trimmed) ? allowedForms(trimmed) : [];
  return looksLikePhone(trimmed) ? allowedForms(`${phoneDigits(trimmed)}@${USER_SERVER}`) : [];
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class PolicyEngine {
  private readonly allowlist: ReadonlySet<string>;
  private reservations: Reservation[] = [];
  /** Timestamps of interactions (react, typing, mark read) in the last window; in memory only, no jitter. */
  private interactions: number[] = [];

  constructor(
    private readonly config: PolicyConfig,
    private readonly store: Store,
    private readonly clock: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
    private readonly random: () => number = Math.random,
    private readonly resolveAlias?: (jid: string) => string[],
  ) {
    this.allowlist = new Set(config.allowedRecipients.flatMap(entryToJids));
  }

  get mode(): PolicyMode {
    return this.config.mode;
  }

  isDryRun(): boolean {
    return this.config.dryRun;
  }

  /** Reading is allowed in every mode; it exists so the service can declare the intent. */
  assertCanRead(): void {}

  /** Requires `mode >= minMode` (readonly < interact < draft < send). */
  assertMode(minMode: PolicyMode, action: string): void {
    if (!modeAtLeast(this.config.mode, minMode)) {
      this.deny({ reason: "mode_too_low", action, required: minMode, current: this.config.mode });
    }
  }

  /** Direct send (send*, edit, delete, forward, group admin): only in `send` mode. */
  assertCanSendDirect(action = "send"): void {
    if (this.config.mode === "send") return;
    if (this.config.mode === "draft") this.deny({ reason: "direct_send_in_draft", action });
    this.deny({ reason: "mode_too_low", action, required: "send", current: this.config.mode });
  }

  /** Create/confirm a draft: `draft` and `send` modes. */
  assertCanDraft(action = "createDraft"): void {
    this.assertMode("draft", action);
  }

  /**
   * Is group sending conditional? (`allowGroups` on and `groupSendConfirmation` `always`). When it is, every
   * group send waits for the owner's yes on the daemon's card. The card does not replace the list: every group
   * must be in `allowedRecipients`, added one by one with the authenticator code.
   */
  groupSendConfirmationRequired(jid?: string): boolean {
    if (!this.config.allowGroups || this.config.groupSendConfirmation !== "always") return false;
    if (jid === undefined) return true;
    // A group the owner released without the card (and that is on the list) skips the confirmation.
    const canonical = canonicalJid(jid);
    const exempt = this.config.groupsWithoutConfirmation ?? [];
    return !(exempt.some((g) => canonicalJid(g) === canonical) && this.allowlist.has(canonical));
  }

  /**
   * Fail-closed allowlist. A `kind` declared by the caller can only tighten the rule (group). A group must also
   * be on the list, with or without the confirmation card; the card is an extra layer, not a substitute.
   * `ownerConfirmsEach` stays in the contract for callers, without waiving anything.
   */
  assertRecipientAllowed(jid: string, kind?: JidKind, _options: RecipientCheckOptions = {}): void {
    const canonical = canonicalJid(jid);
    const derived = jidKind(canonical);
    const isGroup = derived === "group" || kind === "group";
    if (!isGroup && derived !== "user" && derived !== "lid") {
      this.deny({ reason: "unsupported_jid", jid: canonical, kind: derived });
    }
    if (isGroup && !this.config.allowGroups) this.deny({ reason: "groups_disabled", jid: canonical });
    if (this.allowlist.size === 0) this.deny({ reason: "allowlist_empty", jid: canonical });

    // The target is not expanded (see `allowedForms`); per-contact equivalents (LID <-> phone) enter as they are.
    const candidates = new Set([canonical]);
    if (!isGroup) {
      for (const alias of this.resolveAlias?.(canonical) ?? []) candidates.add(canonicalJid(alias));
    }
    for (const candidate of candidates) {
      if (this.allowlist.has(candidate)) return;
    }
    this.deny(
      derived === "lid"
        ? { reason: "unresolved_lid", jid: canonical }
        : { reason: "not_allowlisted", jid: canonical },
    );
  }

  /**
   * Checks perMinute/perHour/perDay/perChat (durable, via `store.countSends`), reserves the slot and
   * waits for the jitter (skipped in dry-run). Throws RATE_LIMITED with `details.retryAfterMs`.
   */
  async acquireSendSlot(chatJid: string): Promise<SendSlot> {
    const chat = canonicalJid(chatJid);
    const now = this.clock();
    this.reservations = this.reservations.filter((r) => now - r.at < RESERVATION_TTL_MS);
    this.assertWithinRateLimits(chat, now);

    const reservation: Reservation = { at: now, chatJid: chat };
    this.reservations.push(reservation);
    const slot: SendSlot = {
      release: () => {
        this.reservations = this.reservations.filter((r) => r !== reservation);
      },
    };
    if (!this.config.dryRun) {
      try {
        await this.sleep(this.jitterMs());
      } catch (error) {
        slot.release();
        throw error;
      }
    }
    return slot;
  }

  /**
   * Limit shared by react/typing/mark read (`interactionsPerMinute`). Synchronous: it checks and
   * records with no race window. Throws RATE_LIMITED with `details.retryAfterMs`.
   */
  acquireInteractionSlot(): void {
    const now = this.clock();
    const limit = this.config.rateLimits.interactionsPerMinute;
    this.interactions = this.interactions.filter((at) => now - at < MINUTE_MS);
    const oldest = this.interactions[0];
    if (this.interactions.length >= limit && oldest !== undefined) {
      const retryAfterMs = Math.max(1, oldest + MINUTE_MS - now);
      throw new WaError(
        "RATE_LIMITED",
        `Interaction rate limit reached (policy.rateLimits.interactionsPerMinute = ${limit}). Retry in ${Math.ceil(retryAfterMs / 1000)}s, or the owner can raise "policy.rateLimits.interactionsPerMinute" in config.json.`,
        { retryAfterMs, limitKey: "policy.rateLimits.interactionsPerMinute", limit },
      );
    }
    this.interactions.push(now);
  }

  /** Random delay, inclusive, in `[jitterMinMs, jitterMaxMs]`. */
  private jitterMs(): number {
    const { jitterMinMs, jitterMaxMs } = this.config.rateLimits;
    return jitterMinMs + Math.floor(this.random() * (jitterMaxMs - jitterMinMs + 1));
  }

  private assertWithinRateLimits(chat: string, now: number): void {
    const r = this.config.rateLimits;
    const windows: { key: string; limit: number; windowMs: number; chatJid?: string }[] = [
      { key: "policy.rateLimits.perMinute", limit: r.perMinute, windowMs: MINUTE_MS },
      { key: "policy.rateLimits.perHour", limit: r.perHour, windowMs: HOUR_MS },
      { key: "policy.rateLimits.perDay", limit: r.perDay, windowMs: DAY_MS },
      {
        key: "policy.rateLimits.perChatPerMinute",
        limit: r.perChatPerMinute,
        windowMs: MINUTE_MS,
        chatJid: chat,
      },
    ];
    let worst: { key: string; limit: number; retryAfterMs: number } | null = null;
    for (const w of windows) {
      const since = now - w.windowMs + 1;
      if (this.countInWindow(since, w.chatJid) < w.limit) continue;
      const retryAfterMs = this.retryAfter(now, w.windowMs, w.limit, w.chatJid);
      if (!worst || retryAfterMs > worst.retryAfterMs) worst = { key: w.key, limit: w.limit, retryAfterMs };
    }
    if (worst) {
      throw new WaError(
        "RATE_LIMITED",
        `Send rate limit reached (${worst.key} = ${worst.limit}). Retry in ${Math.ceil(worst.retryAfterMs / 1000)}s, or the owner can raise "${worst.key}" in config.json.`,
        { retryAfterMs: worst.retryAfterMs, limitKey: worst.key, limit: worst.limit },
      );
    }
  }

  /** Durable sends + in-flight reservations with `at >= since`. */
  private countInWindow(since: number, chatJid?: string): number {
    const inflight = this.reservations.filter(
      (r) => r.at >= since && (chatJid === undefined || r.chatJid === chatJid),
    ).length;
    return this.store.countSends(since, chatJid) + inflight;
  }

  /**
   * Shortest wait until the count in the window falls below the limit. The count is non-increasing in
   * `since`, so an exact bisection (to the millisecond) using only `countSends`.
   */
  private retryAfter(now: number, windowMs: number, limit: number, chatJid?: string): number {
    let lo = now - windowMs + 1; // count >= limit
    let hi = now + 1; // count 0 < limit
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.countInWindow(mid, chatJid) >= limit) lo = mid;
      else hi = mid;
    }
    return Math.max(1, hi + windowMs - 1 - now);
  }

  private deny(denial: PolicyDenial): never {
    throw new WaError("POLICY_DENIED", describeDenial(denial), { ...denial });
  }
}
