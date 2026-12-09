/**
 * The assistant's account queue read together with each account's state. No I/O beyond the repository: who is
 * available for a task class, who is blocked and until when, and when the first one comes back.
 */

import { resolve } from "node:path";
import type { BackendSkip, Clock, QueueTaskClass, TaskClass } from "../../core/agent-ports.js";
import {
  accountOf,
  type BackendSpec,
  isClaudeCliBackend,
  isLastResortBackend,
} from "../../policy/assistant-config-schema.js";
import type { BackendAccountRef, BackendBlockReason, BackendStateStore } from "../store/agent-store.js";
import {
  type AccountIdentityProbe,
  type AccountRegistryReader,
  type AccountRegistrySnapshot,
  ASSISTANT_RESERVATION_HOLDER,
} from "./account-registry.js";

/** An account without a login stays at the end of the queue for this long; then it returns to its position and is tried again. */
export const NEEDS_LOGIN_RECHECK_MS = 10 * 60 * 1000;

/**
 * An account at its usage limit with no reset time stays at the end of the queue for this long and, with another
 * account in the class, the limiter holds requests until then. It is not a reset time: the notice to the user gives no
 * time.
 */
export const USAGE_LIMIT_RECHECK_MS = 10 * 60 * 1000;

/** Claude's `resetsAt` is in seconds; milliseconds are accepted too. */
export function toEpochMs(resetsAt: number): number {
  return resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
}

/** The earliest return among accounts blocked by a usage limit (ms), or `null` when none has a time. */
export function firstUsageReset(skips: readonly BackendSkip[]): number | null {
  let earliest: number | null = null;
  for (const skip of skips) {
    if (skip.reason !== "usage_limit" || skip.until === null) continue;
    earliest = earliest === null ? skip.until : Math.min(earliest, skip.until);
  }
  return earliest;
}

/** Account reference in the repository: the stable identity and the current queue id. */
export function refOf(spec: BackendSpec): BackendAccountRef {
  return { account: accountOf(spec), backendId: spec.id };
}

/** Registry account matching the queue folder (`configDir` null = default slot). */
function registryAccountOf(snapshot: AccountRegistrySnapshot, spec: BackendSpec) {
  if (!isClaudeCliBackend(spec)) return null;
  const dir = spec.configDir === null ? null : resolve(spec.configDir);
  return snapshot.accounts.find((account) => account.configDir === dir) ?? null;
}

/**
 * No account in the class can run now. `usageResetAt`: the earliest return from a usage limit (the notice to the user;
 * `null` when no limited account gave a time); `retryAt`: when some account can be tried again (includes the re-checks
 * for limits without a reset time and for login).
 */
export interface ClassBlock {
  usageResetAt: number | null;
  retryAt: number;
}

export interface BackendQueueDeps {
  specs: () => readonly BackendSpec[];
  state: Pick<BackendStateStore, "get">;
  clock: Clock;
  /** Claude account registry (read-only). Absent or without a registry: the queue behaves as usual. */
  registry?: AccountRegistryReader;
  /** `accountHash` of each folder's account, read from `.claude.json` (the hash only). Absent: only the registry is used. */
  identity?: AccountIdentityProbe;
}

/** Block reasons that apply to the whole real account (all its folders); login is per folder. */
const ACCOUNT_WIDE_BLOCKS: ReadonlySet<BackendBlockReason> = new Set(["usage_limit", "usage_limit_no_reset"]);

export class BackendQueue {
  constructor(private readonly deps: BackendQueueDeps) {}

  /**
   * The `~/.claude` account (`configDir: null`). The schema guarantees exactly one when there is an Anthropic account;
   * `null` in a queue without an Anthropic account (a machine with gateways only), where there is no dev session.
   */
  home(): BackendSpec | null {
    return this.deps.specs().find((spec) => isClaudeCliBackend(spec) && spec.configDir === null) ?? null;
  }

  /** Accounts serving the class, in configuration order. The dev session only runs on the `~/.claude` account. */
  eligible(taskClass: TaskClass): BackendSpec[] {
    if (taskClass === "dev-session") {
      const home = this.home();
      return home ? [home] : [];
    }
    return this.deps.specs().filter((spec) => spec.classes.includes(taskClass));
  }

  /** Queue account with this identity, or `null` when it is no longer in the configuration. */
  specOf(account: string): BackendSpec | null {
    return this.deps.specs().find((spec) => accountOf(spec) === account) ?? null;
  }

  /** End of a usage-limit block with a reset time (ms), or `null` when the account is not blocked. */
  usageBlockedUntil(spec: BackendSpec, now: number = this.deps.clock.now()): number | null {
    return this.blockedUntil(spec, "usage_limit", now);
  }

  /** End of the re-check wait for a usage limit without a reset time (ms), or `null`. */
  usageRecheckUntil(spec: BackendSpec, now: number = this.deps.clock.now()): number | null {
    return this.blockedUntil(spec, "usage_limit_no_reset", now);
  }

  /** End of the login re-check wait (ms), or `null` when the account did not recently fail on login. */
  needsLoginUntil(spec: BackendSpec, now: number = this.deps.clock.now()): number | null {
    return this.blockedUntil(spec, "needs_login", now);
  }

  /**
   * A usage limit applies to the real account: a limit hit on one folder blocks the other folders of the same account
   * (same `accountHash`) until the same reset. Nothing leaves the queue; the group just counts as one account.
   */
  private blockedUntil(spec: BackendSpec, reason: BackendBlockReason, now: number): number | null {
    const members = ACCOUNT_WIDE_BLOCKS.has(reason) ? this.groupOf(spec) : [spec];
    let latest: number | null = null;
    for (const member of members) {
      const state = this.deps.state.get(accountOf(member));
      if (state?.blockReason !== reason || state.blockedUntil === null || state.blockedUntil <= now) continue;
      latest = latest === null ? state.blockedUntil : Math.max(latest, state.blockedUntil);
    }
    return latest;
  }

  /** Queue folders that are the same real account as `spec` (includes `spec`). With no known identity, only itself. */
  groupOf(spec: BackendSpec): BackendSpec[] {
    const key = this.realAccountKey(spec);
    if (key === null) return [spec];
    return this.deps.specs().filter((other) => other === spec || this.realAccountKey(other) === key);
  }

  /** How many distinct real accounts are in the list (folders of the same account count once). */
  distinctAccounts(specs: readonly BackendSpec[]): number {
    const keys = new Set<string>();
    for (const spec of specs) keys.add(this.realAccountKey(spec) ?? `spec:${accountOf(spec)}`);
    return keys.size;
  }

  /**
   * The account has a live reservation held by someone other than the assistant (for example the user's own
   * interactive session). The router moves it to the end of the queue on non-urgent tasks; it never removes it. A
   * reservation held by the assistant itself does not count.
   */
  reservedByOther(spec: BackendSpec, now: number = this.deps.clock.now()): boolean {
    const snapshot = this.deps.registry?.read() ?? null;
    if (snapshot === null) return false;
    const reserved = new Set(
      snapshot.reservations
        .filter((entry) => entry.holder !== ASSISTANT_RESERVATION_HOLDER && entry.expiresAt > now)
        .map((entry) => entry.accountId),
    );
    if (reserved.size === 0) return false;
    const own = registryAccountOf(snapshot, spec);
    if (own && reserved.has(own.id)) return true;
    const key = this.realAccountKey(spec);
    return key !== null && snapshot.accounts.some((a) => a.accountHash === key && reserved.has(a.id));
  }

  /**
   * Identity of the folder's real account (6-hex hash): first the one read from the folder's `.claude.json` (the default
   * slot's account can change hot), then the registry's. `null` for anything that is not a Claude account or has no
   * identity.
   */
  private realAccountKey(spec: BackendSpec): string | null {
    if (!isClaudeCliBackend(spec)) return null;
    const read = this.deps.identity?.hashOf(spec.configDir);
    if (read) return read;
    const snapshot = this.deps.registry?.read() ?? null;
    if (snapshot === null) return null;
    const entry = registryAccountOf(snapshot, spec);
    if (entry?.accountHash) return entry.accountHash;
    const group = entry && snapshot.duplicateGroups.find((g) => g.accountIds.includes(entry.id));
    return group?.accountHash ?? null;
  }

  /**
   * May a last-resort entry answer now? Only when every other entry serving the class is out: blocked by a usage limit
   * that returns at least `lastResortWaitMinutes` from now (or with no reset time given), or without a login, or
   * already failed in this turn (`failedNow`, by id). A Claude account that is free, or that comes back sooner than
   * the wait, keeps the entry idle. No other entry in the class means closed: the role never stands alone.
   */
  lastResortOpen(
    spec: BackendSpec,
    taskClass: QueueTaskClass,
    failedNow: ReadonlySet<string> = new Set(),
    now: number = this.deps.clock.now(),
  ): boolean {
    if (!isLastResortBackend(spec)) return true;
    const waitMs = spec.lastResortWaitMinutes * 60 * 1000;
    const others = this.eligible(taskClass).filter((other) => !isLastResortBackend(other));
    if (others.length === 0) return false;
    for (const other of others) {
      if (failedNow.has(other.id)) continue;
      const usage = this.usageBlockedUntil(other, now);
      if (usage !== null) {
        if (usage - now < waitMs) return false;
        continue;
      }
      // A limit with no reset time or a missing login: nothing says it comes back soon.
      if (this.usageRecheckUntil(other, now) !== null || this.needsLoginUntil(other, now) !== null) continue;
      return false;
    }
    return true;
  }

  /**
   * When the class has an account to try again. `null` = some account is free now, or all the non-free ones are only
   * missing a login (so the run proceeds, fails on login and the user gets that notice). With some account at its
   * usage limit and the others at the limit or recently without login, none is tried until `retryAt`. A limit without a
   * reset time only holds the class when it has more than one account: with a single account every request is tried,
   * as before the queue existed.
   */
  classBlock(taskClass: QueueTaskClass): ClassBlock | null {
    const now = this.deps.clock.now();
    // A last-resort entry counts as free only while it is open; a closed one is not part of the class for the limiter.
    const eligible = this.eligible(taskClass).filter(
      (spec) => !isLastResortBackend(spec) || this.lastResortOpen(spec, taskClass, new Set(), now),
    );
    const shared = this.distinctAccounts(eligible) > 1;
    let limited = false;
    let usageResetAt: number | null = null;
    let retryAt = Number.POSITIVE_INFINITY;
    for (const spec of eligible) {
      const usage = this.usageBlockedUntil(spec, now);
      const recheck = usage === null && shared ? this.usageRecheckUntil(spec, now) : null;
      const login = usage === null && recheck === null ? this.needsLoginUntil(spec, now) : null;
      const until = usage ?? recheck ?? login;
      if (until === null) return null;
      if (usage !== null || recheck !== null) limited = true;
      if (usage !== null) usageResetAt = usageResetAt === null ? usage : Math.min(usageResetAt, usage);
      retryAt = Math.min(retryAt, until);
    }
    return limited ? { usageResetAt, retryAt } : null;
  }
}
