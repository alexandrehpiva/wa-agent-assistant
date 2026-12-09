/**
 * `BackendRouter`: the `ClaudeRunner` that picks the account for each run by walking the `assistant.backends` queue.
 *
 * - The dev session (`dev-session`) runs only on the `~/.claude` account and never switches account: a blocked account
 *   returns the usage-limit failure without running anything.
 * - A resumed conversation (`resume`) only comes back with `--resume` on the account that opened it, by account (folder)
 *   identity, never by queue id. With no confirmed owner (conversation without a record, or the account left the
 *   queue), no account resumes: the main conversation (`mainConversation`) restarts with the context assembled by the
 *   daemon and the others do not run. One account's `claude` history is never copied to another.
 * - It moves on to the next account only on a usage limit or a missing login, and only before any tool of the turn:
 *   after a `tool_use`, the whole turn (recoveries included, via the shared `turn`) stays on the account where it ran.
 * - Each account's usage comes from the account manager (`cca status --json`, through the queue's advisor) when it is
 *   installed: an account it measures as blocked is skipped until its reset, and one it measures as free after a block
 *   was recorded is tried again. The assistant keeps no usage algorithm of its own; a block it records belongs to the
 *   real account behind the folder at that moment, so a hot swap of the `~/.claude` slot does not carry it to another.
 * - An account blocked by a usage limit is skipped until its reset time; an account at the limit with no reset time or
 *   without a login goes to the end of the queue until the re-check. The block is re-read before each attempt (another
 *   parallel run may have written it).
 * - No account answered and some are at the usage limit: the failure is the usage limit (with the earliest reset, if
 *   any gave a time), never another account's last failure. With more than one account in the class it comes out as
 *   `usageLimitQueued`.
 * - A last-resort entry (`lastResort`) goes after every other entry, pending ones included, and only runs while the
 *   others are out for at least its wait (`BackendQueue.lastResortOpen`). It never keeps a resumed conversation: once an
 *   account is back, the next turn of the main conversation goes back to it with the restart prompt. Its launch profile
 *   is the request's, the same one the Claude accounts get.
 * - The returned cost sums all attempts of the request; the accumulated total is the one of the session that answered.
 */
import { randomUUID } from "node:crypto";
import type {
  BackendSkip,
  BackendSwitch,
  ClaudeEvent,
  ClaudeRunner,
  ClaudeRunResult,
  Clock,
  TaskClass,
} from "../../core/agent-ports.js";
import {
  accountOf,
  type BackendSpec,
  isClaudeCliBackend,
  isLastResortBackend,
} from "../../policy/assistant-config-schema.js";
import { describeBackend } from "../providers/provider-description.js";
import type { RunnerRequest } from "../runner/claude-runner.js";
import type { BackendStateStore } from "../store/agent-store.js";
import {
  type BackendQueue,
  firstUsageReset,
  NEEDS_LOGIN_RECHECK_MS,
  refOf,
  toEpochMs,
  USAGE_LIMIT_RECHECK_MS,
} from "./queue.js";

/** A queue account: runs like the plain runner and says, without running anything, when it knows it has no login. */
export interface AccountBackend extends ClaudeRunner {
  run(req: RunnerRequest): Promise<ClaudeRunResult>;
  needsLogin?(): boolean;
}

export interface BackendRouterDeps {
  queue: BackendQueue;
  state: BackendStateStore;
  clock: Clock;
  /** Creates the runner of an account (called once per account and folder). */
  createBackend(spec: BackendSpec): AccountBackend;
  newSessionId?: () => string;
}

/** Run class when the request does not say: a delegated profile is a dev session; with the `wa` server, an assistant turn. */
export function taskClassOf(req: RunnerRequest): TaskClass {
  if (req.taskClass) return req.taskClass;
  if (req.profile.kind === "delegated") return "dev-session";
  return req.mcpConfig?.wa ? "assistant-turn" : "aux-no-tools";
}

/** Failures where the next account can answer in this one's place. */
function skipOf(spec: BackendSpec, result: ClaudeRunResult): BackendSkip | null {
  if (result.failure === "usage_limit") {
    const until = result.usageLimitResetsAt ? toEpochMs(result.usageLimitResetsAt) : null;
    return skipFor(spec, "usage_limit", until);
  }
  if (result.failure === "not_logged_in") return skipFor(spec, "needs_login", null);
  /** 5xx or network error on the local HTTP provider: try the next backend in the same turn. */
  if (result.failure === "backend_unavailable") return skipFor(spec, "unavailable", null);
  return null;
}

/** The skip carries the provider name and the login command when the entry is not a Claude account. */
function skipFor(spec: BackendSpec, reason: BackendSkip["reason"], until: number | null): BackendSkip {
  if (isClaudeCliBackend(spec)) return { backendId: spec.id, reason, until };
  const { displayName, loginWords } = describeBackend(spec);
  return { backendId: spec.id, reason, until, provider: { name: displayName, loginHint: loginWords } };
}

/**
 * The group assistant only runs on a single-harness provider that serves groups (today, only the Anthropic account:
 * Anthropic's server tools and the restricted profile are enforced through argv). The legacy paths (`agent-cli`,
 * `openai-http`) never serve groups.
 */
function servesGroup(spec: BackendSpec): boolean {
  return describeBackend(spec).capabilities?.anthropicServerTools === true;
}

/**
 * A turn with an image does not go to a single-harness provider that declares it cannot see images (9router with the
 * conservative default); the queue moves on to the next entry. The legacy paths keep their own rules.
 */
function refusesImages(spec: BackendSpec, req: RunnerRequest): boolean {
  if (!req.images || req.images.length === 0) return false;
  return describeBackend(spec).capabilities?.images === false;
}

/**
 * Entries that already failed in this turn without leaving a block in the state (the provider did not respond). The
 * usage limits and missing logins are already in the state, with their return time.
 */
function unavailableIds(skipped: ReadonlyMap<string, BackendSkip>): Set<string> {
  return new Set(
    [...skipped.values()].filter((skip) => skip.reason === "unavailable").map((skip) => skip.backendId),
  );
}

/** Who answered the main conversation last time (identity and the id to tell the user). */
interface LastAnswer {
  account: string;
  backendId: string;
}

export class BackendRouter implements ClaudeRunner {
  private readonly backends = new Map<string, AccountBackend>();

  constructor(private readonly deps: BackendRouterDeps) {}

  async run(req: RunnerRequest): Promise<ClaudeRunResult> {
    const result = await this.route(req);
    if (result.ok || result.failure !== "usage_limit") return result;
    if (this.deps.queue.distinctAccounts(this.deps.queue.eligible(taskClassOf(req))) < 2) return result;
    return { ...result, usageLimitQueued: true };
  }

  private async route(req: RunnerRequest): Promise<ClaudeRunResult> {
    // The account manager's measurement of each account (cached, cheap; none = only the recorded blocks count).
    await this.deps.queue.refreshAdvice();
    const taskClass = taskClassOf(req);
    if (taskClass === "dev-session") {
      // Queue without an Anthropic account (gateways only): there is nowhere to run a dev session.
      const home = this.deps.queue.home();
      return home ? this.runPinned(home, req, false) : this.unavailable(req, null, new Map(), 0);
    }
    const eligible = this.deps.queue.eligible(taskClass);
    const turn = req.turn;
    if (turn?.ranTools && turn.account !== null) {
      const pinned = eligible.find((spec) => accountOf(spec) === turn.account);
      return pinned ? this.runPinned(pinned, req, true) : this.unavailable(req, null, new Map(), 0);
    }

    const now = this.deps.clock.now();
    const owner = req.resume ? this.deps.state.ownerOf(req.sessionId) : null;
    const ownerSpec = owner === null ? null : (eligible.find((spec) => accountOf(spec) === owner) ?? null);
    // The main conversation does not stay on a last-resort entry: an account that is back takes it over.
    const sticky = ownerSpec && isLastResortBackend(ownerSpec) && req.mainConversation ? null : ownerSpec;
    // Last-resort entries always come last, whatever their position in the configuration.
    const ranked = [
      ...eligible.filter((spec) => !isLastResortBackend(spec)),
      ...eligible.filter(isLastResortBackend),
    ];
    const preference = sticky ? [sticky, ...ranked.filter((spec) => spec !== sticky)] : ranked;
    const pending = new Map<string, BackendSkip>();
    for (const spec of preference) {
      if (this.deps.queue.usageRecheckUntil(spec, now) !== null)
        pending.set(spec.id, skipFor(spec, "usage_limit", null));
      else if (this.deps.queue.needsLoginUntil(spec, now) !== null)
        pending.set(spec.id, skipFor(spec, "needs_login", null));
    }
    // An account reserved by another holder goes after the free ones and before those awaiting a re-check, only on
    // non-urgent tasks; the owner of a resumed conversation stays where it was. Nobody leaves the queue.
    const reserved = (spec: BackendSpec): boolean =>
      req.urgency !== "interactive" && spec !== ownerSpec && this.deps.queue.reservedByOther(spec, now);
    const regular = preference.filter((spec) => !isLastResortBackend(spec) || spec === sticky);
    const order = [
      ...regular.filter((spec) => !pending.has(spec.id) && !reserved(spec)),
      ...regular.filter((spec) => !pending.has(spec.id) && reserved(spec)),
      ...regular.filter((spec) => pending.has(spec.id)),
      ...preference.filter((spec) => !regular.includes(spec)),
    ];
    const previous = req.mainConversation ? this.lastAnswer() : null;
    const skipped = new Map<string, BackendSkip>();

    let last: ClaudeRunResult | null = null;
    let spent = 0;
    let lastResortSkip: BackendSkip | null = null;
    for (const spec of order) {
      if (req.signal.aborted) break;
      if (req.profile.kind === "group" && !servesGroup(spec)) continue;
      if (refusesImages(spec, req)) continue;
      const restarts = req.resume && spec !== ownerSpec;
      if (restarts && !req.mainConversation) continue;
      // Idle while another entry is free or comes back soon. A resumed non-main conversation that lives on the entry has
      // nowhere else to go, so it is not gated.
      if (
        isLastResortBackend(spec) &&
        spec !== sticky &&
        !this.deps.queue.lastResortOpen(spec, taskClass, unavailableIds(skipped))
      )
        continue;
      const until = this.deps.queue.usageBlockedUntil(spec);
      if (until !== null) {
        skipped.set(spec.id, skipFor(spec, "usage_limit", until));
        continue;
      }
      if (this.backend(spec).needsLogin?.()) {
        this.markNeedsLogin(spec, "config_dir_missing");
        const skip = skipFor(spec, "needs_login", null);
        skipped.set(spec.id, skip);
        if (isLastResortBackend(spec)) lastResortSkip = skip;
        continue;
      }
      const { result, ranTools } = await this.attempt(spec, restarts ? this.restartRequest(req) : req, req);
      spent += result.costUsdDelta;
      const outcome: ClaudeRunResult = {
        ...result,
        costUsdDelta: spent,
        backendId: spec.id,
        ...(restarts ? { conversationRestarted: true } : {}),
      };
      if (result.ok) {
        const ahead = this.skipsAhead(preference, spec, skipped, pending);
        return this.withSwitch(outcome, spec, eligible, ahead, previous, req);
      }
      last = outcome;
      const skip = skipOf(spec, result);
      if (!skip || ranTools || req.signal.aborted) return outcome;
      skipped.set(spec.id, skip);
      if (isLastResortBackend(spec)) lastResortSkip = skip;
    }
    const failed = this.unavailable(req, last, skipped, spent);
    // The owner learns that the fallback was configured but could not answer (for example, no key in the Keychain).
    return lastResortSkip === null ? failed : { ...failed, lastResortSkipped: lastResortSkip };
  }

  /**
   * A single account, no switching: the dev session (always on `~/.claude`) and the rest of a turn that already ran a
   * tool. Outside the dev session, `--resume` is only valid on the account that owns the conversation; otherwise the
   * main one restarts and the others do not run.
   */
  private async runPinned(
    spec: BackendSpec,
    req: RunnerRequest,
    checkOwner: boolean,
  ): Promise<ClaudeRunResult> {
    const until = this.deps.queue.usageBlockedUntil(spec);
    if (until !== null) {
      return this.unavailable(req, null, new Map([[spec.id, skipFor(spec, "usage_limit", until)]]), 0);
    }
    const restarts = checkOwner && req.resume && this.deps.state.ownerOf(req.sessionId) !== accountOf(spec);
    if (restarts && !req.mainConversation) return this.unavailable(req, null, new Map(), 0);
    const previous = req.mainConversation ? this.lastAnswer() : null;
    const { result } = await this.attempt(spec, restarts ? this.restartRequest(req) : req, req);
    const outcome: ClaudeRunResult = {
      ...result,
      backendId: spec.id,
      ...(restarts ? { conversationRestarted: true } : {}),
    };
    if (!result.ok || !checkOwner) return outcome;
    return this.withSwitch(outcome, spec, this.deps.queue.eligible(taskClassOf(req)), [], previous, req);
  }

  /** Runs one attempt on an account, marks the turn (account and tool) and records the outcome in the account state. */
  private async attempt(
    spec: BackendSpec,
    request: RunnerRequest,
    original: RunnerRequest,
  ): Promise<{ result: ClaudeRunResult; ranTools: boolean }> {
    const turn = original.turn;
    let ranTools = false;
    if (turn) turn.account = accountOf(spec);
    if (request !== original) original.mainConversation?.onRestart?.();
    const startedAt = this.deps.clock.now();
    // The account the slot held when the attempt started: a hot swap during the run must not move its limit elsewhere.
    const identityAtStart = this.deps.queue.identityOf(spec);
    const result = await this.backend(spec).run({
      ...request,
      onEvent: (event: ClaudeEvent) => {
        if (event.type === "tool_use") {
          ranTools = true;
          if (turn) turn.ranTools = true;
        }
        original.onEvent?.(event);
      },
    });
    this.record(spec, original, result, startedAt, identityAtStart);
    return { result, ranTools };
  }

  private backend(spec: BackendSpec): AccountBackend {
    // The account identity covers folder, workDir, server and model: if any changes, it is another backend.
    const key = `${spec.id}\u0000${accountOf(spec)}`;
    let backend = this.backends.get(key);
    if (!backend) {
      backend = this.deps.createBackend(spec);
      this.backends.set(key, backend);
    }
    return backend;
  }

  /** The conversation moves to another account: a new conversation, with the restart prompt assembled by the daemon. */
  private restartRequest(req: RunnerRequest): RunnerRequest {
    const { forkSession: _fork, ...rest } = req;
    return {
      ...rest,
      sessionId: (this.deps.newSessionId ?? randomUUID)(),
      resume: false,
      prompt: req.mainConversation?.restartPrompt() ?? req.prompt,
      previousCostUsdTotal: 0,
    };
  }

  private record(
    spec: BackendSpec,
    req: RunnerRequest,
    result: ClaudeRunResult,
    startedAt: number,
    identityAtStart: string | null,
  ): void {
    const ref = refOf(spec);
    if (taskClassOf(req) !== "dev-session") this.deps.state.bindSession(result.sessionId, ref.account);
    if (result.ok) {
      this.deps.state.recordSuccess(ref, { startedAt, answeredMain: req.mainConversation !== undefined });
      return;
    }
    if (result.failure === "not_logged_in") {
      this.markNeedsLogin(spec, result.failure);
      return;
    }
    if (result.failure === "usage_limit") {
      const now = this.deps.clock.now();
      const reset = result.usageLimitResetsAt ? toEpochMs(result.usageLimitResetsAt) : null;
      // The real account behind the folder: the `~/.claude` slot can be hot-swapped later, and this block is the
      // limit of the account that hit it, not of whoever the slot holds afterwards.
      // When the slot changed account while the run was going, who hit the limit is unknown: no identity, which
      // keeps the block on this folder only.
      const identityNow = this.deps.queue.identityOf(spec);
      const identity = identityNow === identityAtStart ? identityNow : null;
      // No reset time (or one already past): a short re-check, never an invented reset time.
      this.deps.state.recordBlock(
        ref,
        reset !== null && reset > now
          ? { reason: "usage_limit", until: reset, failure: "usage_limit", identity }
          : {
              reason: "usage_limit_no_reset",
              until: now + USAGE_LIMIT_RECHECK_MS,
              failure: "usage_limit",
              identity,
            },
      );
      return;
    }
    this.deps.state.recordFailure(ref, result.failure ?? "spawn_error");
  }

  private markNeedsLogin(spec: BackendSpec, failure: string): void {
    this.deps.state.recordBlock(refOf(spec), {
      reason: "needs_login",
      until: this.deps.clock.now() + NEEDS_LOGIN_RECHECK_MS,
      failure,
    });
  }

  private lastAnswer(): LastAnswer | null {
    let latest: { record: { account: string; backendId: string }; at: number } | null = null;
    for (const state of this.deps.state.list()) {
      if (state.lastAnsweredAt === null) continue;
      if (!latest || state.lastAnsweredAt > latest.at) latest = { record: state, at: state.lastAnsweredAt };
    }
    if (!latest) return null;
    const { account, backendId } = latest.record;
    return { account, backendId: this.deps.queue.specOf(account)?.id ?? backendId };
  }

  /** Accounts ahead of the one that answered and why they did not (blocked, or at the end of the queue until the re-check). */
  private skipsAhead(
    preference: readonly BackendSpec[],
    answered: BackendSpec,
    skipped: ReadonlyMap<string, BackendSkip>,
    pending: ReadonlyMap<string, BackendSkip>,
  ): BackendSkip[] {
    const ahead: BackendSkip[] = [];
    for (const spec of preference) {
      if (spec === answered) break;
      const skip = skipped.get(spec.id) ?? pending.get(spec.id);
      if (skip) ahead.push(skip);
    }
    return ahead;
  }

  /** Main conversation answered by a different account than last time: says which one, and why. */
  private withSwitch(
    result: ClaudeRunResult,
    answered: BackendSpec,
    eligible: readonly BackendSpec[],
    ahead: BackendSkip[],
    previous: LastAnswer | null,
    req: RunnerRequest,
  ): ClaudeRunResult {
    if (!req.mainConversation) return result;
    if (previous?.account === accountOf(answered)) return result;
    if (previous === null && ahead.length === 0) return result;
    const stillQueued = previous !== null && eligible.some((spec) => accountOf(spec) === previous.account);
    const backendSwitch: BackendSwitch = {
      fromId: previous?.backendId ?? null,
      reason: ahead.length > 0 ? "skipped" : stillQueued ? "returned" : "left_queue",
      skipped: ahead,
    };
    return { ...result, backendSwitch };
  }

  /**
   * No account answered. With some account at its usage limit (with or without a reset time), the failure is the usage
   * limit, with the earliest reset when any gave a time (the same notice as with a single account); otherwise, the
   * failure of the last attempt or the missing login.
   */
  private unavailable(
    req: RunnerRequest,
    last: ClaudeRunResult | null,
    skipped: ReadonlyMap<string, BackendSkip>,
    spent: number,
  ): ClaudeRunResult {
    const skips = [...skipped.values()];
    const base: ClaudeRunResult = last ?? {
      ok: false,
      text: "",
      sessionId: req.sessionId,
      numTurns: 0,
      costUsdDelta: 0,
      costUsdTotal: req.previousCostUsdTotal ?? 0,
      permissionDenials: [],
      failure: skips.some((skip) => skip.reason === "usage_limit")
        ? "usage_limit"
        : skips.length > 0
          ? "not_logged_in"
          : "spawn_error",
    };
    const withCost: ClaudeRunResult = { ...base, costUsdDelta: spent };
    if (!skips.some((skip) => skip.reason === "usage_limit")) return withCost;
    const reset = firstUsageReset(skips);
    const { usageLimitResetsAt: _stale, ...rest } = withCost;
    return {
      ...rest,
      failure: "usage_limit",
      ...(reset === null ? {} : { usageLimitResetsAt: Math.ceil(reset / 1000) }),
    };
  }
}
