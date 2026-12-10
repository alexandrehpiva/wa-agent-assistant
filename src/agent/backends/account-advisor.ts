/**
 * Read-only advice from the Claude account manager (`cca`) about how much room each account has. The assistant has no
 * algorithm of its own for measuring plan usage: the account manager measures it (and swaps the `~/.claude` slot), and
 * the assistant asks it through `cca status --json` (stable, version 1, cache and files only, no tokens spent).
 *
 * - `AccountAdvisor`: port. `read()` is synchronous (the queue is) and returns the last advice or `null` when there is
 *   none or it is too old to trust; `refresh()` asks the account manager again, at most once per `cacheMs`.
 * - `CcaCliAdvisor`: the on-disk implementation. A missing binary, a timeout or an unreadable answer yields no advice
 *   (the queue then behaves exactly as without the account manager). The warning never carries output or paths.
 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import type { Clock } from "../../core/agent-ports.js";

/** Advice older than this is ignored: a swap or a new limit may have happened since. */
export const ACCOUNT_ADVICE_MAX_AGE_MS = 5 * 60 * 1000;
/** How long `refresh()` reuses the last answer. */
export const ACCOUNT_ADVICE_CACHE_MS = 30 * 1000;
const CCA_TIMEOUT_MS = 8000;

export interface AdvisedAccount {
  readonly id: string;
  /** Absolute account folder as the account manager registers it. */
  readonly configDir: string | null;
  /** The account manager measured this account (`false` = no number to trust). */
  readonly measured: boolean;
  /** When the usage was measured (epoch ms), or `null`. */
  readonly measuredAt: number | null;
  readonly blocked: boolean;
  /** When a block ends (epoch ms), or `null`. */
  readonly blockedUntil: number | null;
  readonly headroomPercent: number | null;
  /** Measured 5-hour and weekly use in percent, with the reset instants (epoch ms); absent when not measured. */
  readonly fiveHourPercent?: number | null;
  readonly fiveHourResetsAt?: number | null;
  readonly weeklyPercent?: number | null;
  readonly weeklyResetsAt?: number | null;
}

export interface AccountAdvice {
  /** When the assistant read it (epoch ms). */
  readonly fetchedAt: number;
  /** Id of the account the default slot (`~/.claude`) holds right now. */
  readonly activeAccountId: string | null;
  readonly accounts: readonly AdvisedAccount[];
}

export interface AccountAdvisor {
  /** Last advice, or `null` when there is none or it is older than `ACCOUNT_ADVICE_MAX_AGE_MS`. */
  read(): AccountAdvice | null;
  /** Asks the account manager again (reuses a recent answer); never throws. */
  refresh(): Promise<void>;
}

/** The account manager's entry for a queue folder (`null` = the default slot), or `null` when it has none. */
export function advisedAccountOf(advice: AccountAdvice, configDir: string | null): AdvisedAccount | null {
  if (configDir === null) {
    return advice.accounts.find((account) => account.id === advice.activeAccountId) ?? null;
  }
  const dir = resolve(configDir);
  return (
    advice.accounts.find((account) => account.configDir !== null && resolve(account.configDir) === dir) ??
    null
  );
}

const timeSchema = z.union([z.iso.datetime({ offset: true }), z.null()]).optional();
const accountSchema = z.looseObject({
  id: z.string().min(1),
  configDir: z.string().min(1).nullable().optional(),
  usage: z
    .looseObject({
      measured: z.boolean().optional(),
      measuredAt: timeSchema,
      blocked: z.boolean().optional(),
      blockedUntil: timeSchema,
      headroomPercent: z.number().nullable().optional(),
      fiveHourPercent: z.number().nullable().optional(),
      fiveHourResetsAt: timeSchema,
      weeklyPercent: z.number().nullable().optional(),
      weeklyResetsAt: timeSchema,
    })
    .optional(),
});
const statusSchema = z.looseObject({
  version: z.literal(1),
  slot: z.looseObject({ activeAccountId: z.string().nullable().optional() }).optional(),
  accounts: z.array(accountSchema),
});

const toMs = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

/** Parses the output of `cca status --json`; `null` when it is not the version this code understands. */
export function parseAccountStatus(text: string, fetchedAt: number): AccountAdvice | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = statusSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    fetchedAt,
    activeAccountId: parsed.data.slot?.activeAccountId ?? null,
    accounts: parsed.data.accounts.map((account) => ({
      id: account.id,
      configDir: account.configDir ?? null,
      measured: account.usage?.measured === true,
      measuredAt: toMs(account.usage?.measuredAt),
      blocked: account.usage?.blocked === true,
      blockedUntil: toMs(account.usage?.blockedUntil),
      headroomPercent: account.usage?.headroomPercent ?? null,
      fiveHourPercent: account.usage?.fiveHourPercent ?? null,
      fiveHourResetsAt: toMs(account.usage?.fiveHourResetsAt),
      weeklyPercent: account.usage?.weeklyPercent ?? null,
      weeklyResetsAt: toMs(account.usage?.weeklyResetsAt),
    })),
  };
}

export type ExecJson = (command: string, args: readonly string[], timeoutMs: number) => Promise<string>;

const defaultExec: ExecJson = (command, args, timeoutMs) =>
  new Promise((resolveText, reject) => {
    execFile(command, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolveText(String(stdout)),
    );
  });

export interface CcaCliAdvisorOptions {
  /** Absolute path of `cca`, resolved when first needed; `null` = not installed (no advice, no error). */
  command: () => Promise<string | null>;
  clock: Clock;
  logger?: { warn(fields: Record<string, unknown>, message: string): void };
  exec?: ExecJson;
  cacheMs?: number;
}

/** Warning texts (fixed, never output of the command). */
export const AccountAdvisorWarning = {
  Unreadable:
    "account manager status unreadable or unavailable; using only the assistant's own account state",
} as const;

export class CcaCliAdvisor implements AccountAdvisor {
  private advice: AccountAdvice | null = null;
  private inflight: Promise<void> | null = null;
  private warned = false;
  /** When the last attempt ended (also a failed one): a slow or broken `cca` is not asked again on every run. */
  private lastAttemptAt: number | null = null;

  constructor(private readonly options: CcaCliAdvisorOptions) {}

  read(): AccountAdvice | null {
    if (this.advice === null) return null;
    return this.options.clock.now() - this.advice.fetchedAt > ACCOUNT_ADVICE_MAX_AGE_MS ? null : this.advice;
  }

  refresh(): Promise<void> {
    const now = this.options.clock.now();
    const ttl = this.options.cacheMs ?? ACCOUNT_ADVICE_CACHE_MS;
    if (this.advice !== null && now - this.advice.fetchedAt < ttl) return Promise.resolve();
    if (this.lastAttemptAt !== null && now - this.lastAttemptAt < ttl) return Promise.resolve();
    this.inflight ??= this.load().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async load(): Promise<void> {
    try {
      const command = await this.options.command();
      if (command === null) return;
      const text = await (this.options.exec ?? defaultExec)(command, ["status", "--json"], CCA_TIMEOUT_MS);
      const advice = parseAccountStatus(text, this.options.clock.now());
      if (advice === null) throw new Error("unexpected shape");
      this.advice = advice;
      this.warned = false;
    } catch {
      // Whatever was read before ages out by itself; nothing in the log carries the output.
      if (!this.warned) this.options.logger?.warn({}, AccountAdvisorWarning.Unreadable);
      this.warned = true;
    } finally {
      this.lastAttemptAt = this.options.clock.now();
    }
  }
}
