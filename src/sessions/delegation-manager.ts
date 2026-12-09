/**
 * Manager for asynchronous delegations to sessions.
 *
 * - `accept` returns `accepted` immediately with the tracking id, the session NAME, the 8-character code and
 *   the idempotency key; the run continues detached. A repeat after an RPC timeout returns the same row and
 *   starts nothing (key `(session, text hash)` for 10 minutes, or the caller's key).
 * - The result ALWAYS arrives: the manager delivers events through the `DelegationNotifier` (`run_output`,
 *   `run_failed`, `delegation_timeout`, `awaiting_handoff`, `live_override`, plus `heads_up` and
 *   `stuck_notice`) even if the caller is already gone; without delivery the row stays
 *   `completed_not_relayed` and is sent again.
 * - Exact states live in the `status` column of `delegations` (the first migration created no `state`
 *   column): the assistant may only claim "written to the session file" or "not written" from those rows.
 * - There is no run time limit; the stuck-run detector only WARNS; the existing cost and turn ceilings still
 *   apply and a stop caused by them is reported to the owner.
 * - The per-session lock follows process lifetime (daemon and child), not the clock.
 *
 * No prompt text, transcript content or tool input goes to logs or log events: logs carry only delegation
 * ids, state and failure class. The result text goes to the owner wrapped as untrusted content, and only
 * through the `run_output` event.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ClaudeRunResult,
  Clock,
  DelegationAccepted,
  DelegationFailureClass,
  DelegationManager,
  DelegationRecord,
  DelegationState,
} from "../core/agent-ports.js";
import { SessionsError } from "./errors.js";
import type { DelegationEntry, DelegationStore, SessionFlagsStore } from "./index-store.js";
import type { LivenessDetector, LivenessState } from "./liveness.js";
import {
  buildNotifyServerSpec,
  exceedsMaxDepth,
  NOTIFY_QUALIFIED_TOOL,
  type NotifyConfig,
  type NotifyServerSpec,
  type NotifyTokenRegistry,
  nextDelegationDepth,
  prependNotifyPreamble,
} from "./notify/index.js";

/** Default idempotency window. */
export const IDEMPOTENCY_WINDOW_MS = 10 * 60_000;
/** Largest safe `setTimeout` delay (above it Node fires after 1 ms): "no limit" in the executor. */
export const MAX_TIMER_MS = 2_147_483_647;
const STUCK_NOTICE_REPEAT_MS = 60 * 60_000;
const MAX_STUCK_CHECK_MS = 60_000;
const SESSION_CODE_LENGTH = 8;

// ---- processes and lock ---------------------------------------------------------------

const execFileAsync = promisify(execFile);

/** Process liveness port (injectable in tests). `token` tells a reused pid apart. */
export interface ProcessProbe {
  alive(pid: number, token: string | null): Promise<boolean>;
  token(pid: number): Promise<string | null>;
}

async function startToken(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export const systemProcessProbe: ProcessProbe = {
  async alive(pid, token) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
    }
    if (!token) return true;
    const current = await startToken(pid);
    return current === null || current === token;
  },
  token: startToken,
};

export interface ProcessLock {
  release(): Promise<void>;
  /** Records the child pid so the lock follows its lifetime after a daemon crash. */
  setChildPid(pid: number): Promise<void>;
}

interface LockFile {
  pid: number;
  token: string | null;
  childPid: number | null;
  childToken: string | null;
  at: number;
}

/**
 * Per-session-id file lock, with process lifetime as the staleness criterion: the lock is only stale when
 * its holder (the daemon) died AND the registered child, if any, did too. Wall-clock age never counts. This
 * daemon only treats a lock as "its own" when it is in the in-memory set.
 */
export class ProcessLiveLocks {
  private readonly held = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly probe: ProcessProbe,
    private readonly now: () => number,
    private readonly ownerPid: number = process.pid,
  ) {}

  private file(sessionId: string): string {
    return path.join(this.dir, `${sessionId}.lock`);
  }

  async tryAcquire(sessionId: string): Promise<ProcessLock | null> {
    if (this.held.has(sessionId)) return null;
    this.held.add(sessionId);
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const file = this.file(sessionId);
      const token = await this.probe.token(this.ownerPid);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await open(file, "wx", 0o600);
          const body: LockFile = {
            pid: this.ownerPid,
            token,
            childPid: null,
            childToken: null,
            at: this.now(),
          };
          await handle.writeFile(JSON.stringify(body));
          await handle.close();
          return {
            release: async () => {
              await rm(file, { force: true });
              this.held.delete(sessionId);
            },
            setChildPid: async (pid) => {
              const childToken = await this.probe.token(pid);
              await writeFile(file, JSON.stringify({ ...body, childPid: pid, childToken }), { mode: 0o600 });
            },
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          if (!(await this.isStale(file))) {
            this.held.delete(sessionId);
            return null;
          }
          await rm(file, { force: true });
        }
      }
      this.held.delete(sessionId);
      return null;
    } catch (err) {
      this.held.delete(sessionId);
      throw err;
    }
  }

  /** `true` when the lock exists and its holder (or the holder's child) is still alive. */
  async isHeld(sessionId: string): Promise<boolean> {
    if (this.held.has(sessionId)) return true;
    const file = this.file(sessionId);
    try {
      await readFile(file, "utf8");
    } catch {
      return false;
    }
    return !(await this.isStale(file));
  }

  private async isStale(file: string): Promise<boolean> {
    let info: Partial<LockFile>;
    try {
      info = JSON.parse(await readFile(file, "utf8")) as Partial<LockFile>;
    } catch {
      return true; // unreadable: there is no verifiable holder
    }
    if (typeof info.pid !== "number") return true;
    // This very daemon, but outside the in-memory set: it forgot the lock (partial crash); the child decides.
    const ownerAlive =
      info.pid === this.ownerPid ? false : await this.probe.alive(info.pid, info.token ?? null);
    if (ownerAlive) return false;
    if (typeof info.childPid === "number") {
      return !(await this.probe.alive(info.childPid, info.childToken ?? null));
    }
    return true;
  }
}

// ---- texts --------------------------------------------------------------------------

/**
 * Fixed phrase per state for tool results (addressed to the model). None of them claims that the message
 * "arrived" or that the owner "will see it": only `completed`, `completed_not_relayed` and `relayed` say the
 * run finished and wrote to the session file; seeing the turn on screen is never claimed.
 */
export const DELEGATION_STATE_PHRASES: Readonly<Record<DelegationState, string>> = {
  queued: "Accepted and queued; nothing has run yet. Say only that it was accepted and is not done.",
  awaiting_handoff:
    "Not started: the target looks open on the owner's computer. The owner was asked to close it and say so, or to say to continue anyway. Say only that it is waiting for that answer.",
  started: "Running now; no result yet. Say only that it was accepted and is running.",
  completed:
    "The run finished and its answer is stored; the owner has not been told yet. The turn was written to the session file; do not claim the owner has seen it.",
  completed_not_relayed:
    "The run finished and the turn was written to the session file, but the result message to the owner is still pending and is being retried. Do not claim the owner has seen it.",
  relayed:
    "The run finished, the turn was written to the session file and the result was delivered to the owner's chat. Do not claim the owner has seen it on the computer.",
  failed:
    "The run did not complete (see the failure class). The owner was told. Do not say it was delivered.",
  timed_out_unknown:
    "The daemon lost this run (restart or vanished process). Whether the turn was written is unknown; say exactly that.",
};

export function delegationStatePhrase(state: DelegationState): string {
  return DELEGATION_STATE_PHRASES[state];
}

const money = (usd: number | null): string => (usd === null ? "unknown amount" : `US$ ${usd.toFixed(2)}`);

/** Texts for the owner, built by the daemon (never model output). */
export const OWNER_TEXTS = {
  awaitingHandoff: (name: string): string =>
    `The session "${name}" seems to be open in one of your editors or terminals. That is fine: the tab does not show the turn live, but when you close it and reopen it the history reloads and the turn appears. Just avoid typing in it while I work. Tell me "ready" when you want me to go ahead, or "continue anyway".`,
  liveOverrideRisk: (): string =>
    "If it is open on your Mac, the tab does not show my turn live, but when you close and reopen it the history reloads and the turn appears. Just avoid typing in it while I work.",
  headsUp: (name: string): string =>
    `I cannot tell whether the session "${name}" is open on your Mac. If it is, the tab does not show my turn live, but when you close and reopen it the history reloads and the turn appears. Just avoid typing in it while I work.`,
  handBack: (sessionId: string): string =>
    `I am done and the session is free. On your Mac, reopen it with \`claude --resume ${sessionId}\` (or pick it from the extension's session list).`,
  runOutput: (name: string, costUsd: number | null, sessionId: string): string =>
    `The session "${name}" replied (cost ${money(costUsd)}). ${OWNER_TEXTS.handBack(sessionId)}`,
  failedBudget: (name: string, maxUsd: number | null, costUsd: number | null): string =>
    `The session "${name}" stopped because it reached the per-run cost ceiling (${maxUsd === null ? "no ceiling configured" : `US$ ${maxUsd.toFixed(2)}`}; spent ${money(costUsd)}). What it already did is saved in the session. Do you want me to continue?`,
  failedTurns: (name: string, maxTurns: number): string =>
    `The session "${name}" stopped because it reached the ceiling of ${maxTurns} turns per run. What it already did is saved in the session. Do you want me to continue?`,
  failedCancelled: (name: string): string => `I cancelled the run in the session "${name}".`,
  failedRefused: (name: string): string =>
    `I could not send to the session "${name}" because another run was using it. Ask me again in a moment.`,
  failedGeneric: (name: string, detail: string): string =>
    `The run in the session "${name}" failed (${detail}). Whatever got done may have been saved in the session.`,
  timedOut: (name: string, finalAnswer: boolean | null): string =>
    `I lost track of the run in the session "${name}" (restart or the process vanished). ${
      finalAnswer === true
        ? "The transcript has a final answer saved."
        : finalAnswer === false
          ? "The transcript has no final answer saved."
          : "I could not check whether a final answer is saved."
    }`,
  lostHandoff: (name: string): string =>
    `I restarted before sending the request to the session "${name}", which was waiting for you to close the tab. Nothing was sent; ask me again.`,
  stuck: (name: string, minutes: number): string =>
    `The session "${name}" has shown no sign of life for ${minutes} min; do you want me to cancel?`,
} as const;

// ---- ports --------------------------------------------------------------------------

export const DELEGATION_EVENT_KINDS = [
  "run_output",
  "run_failed",
  "delegation_timeout",
  "awaiting_handoff",
  "live_override",
  "heads_up",
  "stuck_notice",
] as const;
export type DelegationEventKind = (typeof DELEGATION_EVENT_KINDS)[number];

export interface DelegationEvent {
  kind: DelegationEventKind;
  delegationId: string;
  sessionId: string;
  sessionName: string;
  /** First 8 characters of the id. */
  sessionCode: string;
  /** Owner text built by the daemon (no session content except the sanitized name). */
  ownerText: string;
  /** Only in `run_output`: the session's answer, redacted and wrapped as untrusted. */
  resultText?: string;
  failureClass?: DelegationFailureClass;
  costUsd?: number | null;
}

/** Delivery to the owner (assistant pipeline). `false` or an error = not delivered; the manager retries. */
export interface DelegationNotifier {
  deliver(event: DelegationEvent): Promise<boolean>;
}

export type DelegatedKind = "readonly" | "approve-each" | "auto";
export type SessionRunMode = "resume" | "fork" | "new";

/** Request validated and resolved by the service (scope, cwd, name). */
export interface PreparedDelegation {
  kind: "send" | "create";
  /** Target of `send` or the new id of `create`. */
  sessionId: string;
  sessionName: string;
  /** Path of the `.jsonl` (absent for `create`). */
  sessionPath: string | null;
  cwd: string;
  /** `cwd` recorded in the transcript (for the detector; may differ from the resolved one). */
  sessionCwd?: string | null;
  mode: SessionRunMode;
  delegated: DelegatedKind;
  prompt: string;
  name?: string;
  /**
   * Launch origin for the bypass rule: anything born from a notice (wake, depth > 1) or from a session never
   * inherits the unlock (`resolveLaunchMode` returns `auto`). Absent = owner or assistant.
   */
  launchOrigin?: "notify_wake" | "session_started";
}

export interface ExecuteJob {
  runId: string;
  prepared: PreparedDelegation;
  /** Final prompt: a single notice preamble, then the assistant's text. */
  prompt: string;
  /** `wa-notify` server of this run (token in `env`); absent when notices are off or muted. */
  notifyServer?: NotifyServerSpec;
  /** Tools to add to the run's `--allowedTools` (the notice tool). The final profile belongs to the integrator. */
  extraAllowedTools: readonly string[];
  signal: AbortSignal;
  /** Child pid as soon as it is born (the executor forwards it to the runner's `onSpawn`). */
  onSpawn: (pid: number) => void;
  /** The profile was built: how the run will launch (bypass only with an active unlock). Stored on the delegation row. */
  onLaunchMode?: (mode: "auto" | "bypass") => void;
  /** Any sign of life from the run (runner event). */
  onSignal: () => void;
}

export interface AcceptRequest {
  kind: "send" | "create";
  sessionId: string | null;
  projectDir?: string;
  text: string;
  name?: string;
  idempotencyKey?: string;
  mode?: "resume" | "fork";
  delegated?: DelegatedKind;
  /** Depth of the notice that originated this request (wake); `null`/absent = request from the owner. */
  parentDepth?: number | null;
  /** Assistant run that delegated (notice correlation). */
  assistantRunId?: string;
  /** The model declared that the owner asked for a direct run (checked by the daemon, never by the manager). */
  ownerAskedDirectRun?: boolean;
  /** Create even if a visible session with the same name exists (the owner asked for another, separate one). */
  allowSameName?: boolean;
}

export interface DelegationAcceptance extends DelegationAccepted {
  state: DelegationState;
  sessionId: string;
  sessionName: string;
  sessionCode: string;
  liveness: LivenessState | null;
  /** `true` when the repeated key returned an existing row (nothing was started). */
  duplicate: boolean;
  phrase: string;
}

export type HandoffAnswer = "ready" | "force";

export interface SessionDelegationManager extends DelegationManager {
  accept(req: AcceptRequest): Promise<DelegationAcceptance>;
  /** Owner's answer to a pending hand-off: `ready` ("ready") or `force` ("continue anyway"). */
  proceed(delegationId: string, answer: HandoffAnswer): Promise<DelegationAcceptance>;
  describe(delegationId: string): { record: DelegationRecord; phrase: string; sessionCode: string } | null;
  /** Boot reconciliation: `started`/`queued` rows without a live process become `timed_out_unknown`, with a notice. */
  reconcile(): Promise<void>;
  /** Resends the `completed_not_relayed` results. */
  retryNotRelayed(): Promise<number>;
  /** Aborts the runs in progress (daemon shutdown). */
  stop(): void;
  /** Waits for the detached runs to finish (tests and clean shutdown). */
  idle(): Promise<void>;
}

export interface DelegationManagerDeps {
  store: DelegationStore;
  flags: SessionFlagsStore;
  locks: ProcessLiveLocks;
  probe: ProcessProbe;
  clock: Clock;
  detector: LivenessDetector | null;
  notifier?: DelegationNotifier;
  newId: () => string;
  whenLive: () => "warn" | "force" | "refuse";
  stuckNoticeMin: number;
  /** Existing ceilings (only for the text of a ceiling stop). */
  limits: { maxTurns: number; maxBudgetUsd: number | null };
  /** Session notice: per-delegation token, preamble and `wa-notify` server. Absent = no notice. */
  notify?: {
    registry: NotifyTokenRegistry;
    config: NotifyConfig;
    serverCommand: string;
    serverBaseArgs?: readonly string[];
    home?: string;
  };
  /** Validation, scope and target resolution (throws `SessionsError`). */
  prepare: (req: AcceptRequest) => Promise<PreparedDelegation>;
  /** Executes the run and returns the runner result (the executor handles the profile, token and observer). */
  execute: (job: ExecuteJob) => Promise<ClaudeRunResult>;
  /** Answer redacted and wrapped as untrusted. */
  wrapResult: (text: string, sessionId: string) => string;
  /** Name and path of an existing session (for events of old rows). */
  describeSession: (sessionId: string) => Promise<{ name: string; path: string | null }>;
  /** Transcript mtime (sign of life for the stuck-run detector). */
  activity?: (sessionPath: string) => Promise<number | null>;
  /** `true` if the last recorded entry is from the assistant; `null` if it could not be checked. */
  inspectFinalAnswer?: (sessionPath: string) => Promise<boolean | null>;
  logger?: { info?(obj: object, msg?: string): void; warn(obj: object | string, msg?: string): void };
  idempotencyWindowMs?: number;
}

const FAILURE_BY_RUNNER: Partial<Record<NonNullable<ClaudeRunResult["failure"]>, DelegationFailureClass>> = {
  budget: "budget",
  max_turns: "turns",
};

function hashKey(parts: readonly string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(`${p.length}:${p}`);
  return `idem_${h.digest("hex").slice(0, 32)}`;
}

function isCallerKey(key: string): boolean {
  return /^[A-Za-z0-9._:-]{8,128}$/.test(key);
}

function recordOf(e: DelegationEntry): DelegationRecord {
  return {
    id: e.id,
    kind: e.kind,
    targetSessionId: e.targetSessionId,
    mode: e.mode,
    state: e.state,
    failureClass: e.failureClass,
    liveOverride: e.liveOverride,
    unlocked: e.unlocked,
    unlockId: e.unlockId,
    queuedAt: e.queuedAt,
    startedAt: e.startedAt,
    endedAt: e.endedAt,
    resultRelayedAt: e.resultRelayedAt,
    costUsd: e.costUsd,
  };
}

interface Pending {
  prepared: PreparedDelegation;
  liveness: LivenessState | null;
  meta: RunMeta;
}

interface RunMeta {
  depth: number;
  assistantRunId: string;
}

export function createDelegationManager(deps: DelegationManagerDeps): SessionDelegationManager {
  const { store, flags, locks, clock } = deps;
  const windowMs = deps.idempotencyWindowMs ?? IDEMPOTENCY_WINDOW_MS;
  const controllers = new Map<string, AbortController>();
  const cancelRequested = new Set<string>();
  const awaiting = new Map<string, Pending>();
  const inflightAccept = new Map<string, Promise<DelegationAcceptance>>();
  const headsUpShown = new Set<string>();
  const running = new Set<Promise<void>>();
  const stuckCancels = new Map<string, () => void>();

  const log = (entry: DelegationEntry, event: string, extra: object = {}): void => {
    deps.logger?.info?.(
      { delegationId: entry.id, state: entry.state, kind: entry.kind, event, ...extra },
      "delegation",
    );
  };

  const code = (sessionId: string): string => sessionId.slice(0, SESSION_CODE_LENGTH);

  async function emit(event: DelegationEvent): Promise<boolean> {
    if (!deps.notifier) return false;
    try {
      return (await deps.notifier.deliver(event)) === true;
    } catch (err) {
      deps.logger?.warn(
        { delegationId: event.delegationId, kind: event.kind, err: String(err) },
        "delegation event delivery failed",
      );
      return false;
    }
  }

  function baseEvent(
    entry: DelegationEntry,
    sessionId: string,
    name: string,
    kind: DelegationEventKind,
    ownerText: string,
  ): DelegationEvent {
    return {
      kind,
      delegationId: entry.id,
      sessionId,
      sessionName: name,
      sessionCode: code(sessionId),
      ownerText,
    };
  }

  function transition(id: string, patch: Parameters<DelegationStore["update"]>[1]): DelegationEntry {
    store.update(id, patch);
    const next = store.get(id);
    if (!next) throw new SessionsError("INVALID_REQUEST", "delegation row vanished");
    log(next, "state", next.failureClass ? { failureClass: next.failureClass } : {});
    return next;
  }

  function acceptance(
    entry: DelegationEntry,
    prepared: { sessionId: string; sessionName: string },
    liveness: LivenessState | null,
    duplicate: boolean,
  ): DelegationAcceptance {
    return {
      accepted: true,
      delegationId: entry.id,
      idempotencyKey: entry.idemKey ?? "",
      state: entry.state,
      sessionId: prepared.sessionId,
      sessionName: prepared.sessionName,
      sessionCode: code(prepared.sessionId),
      liveness,
      duplicate,
      phrase: delegationStatePhrase(entry.state),
    };
  }

  // ---- stuck-run detector (warns only) -----------------------------------------------

  function watchStuck(
    entry: DelegationEntry,
    prepared: PreparedDelegation,
    signalAt: { value: number },
  ): void {
    const noticeMs = Math.max(1, deps.stuckNoticeMin) * 60_000;
    const every = Math.min(MAX_STUCK_CHECK_MS, noticeMs);
    let lastNotice: number | null = null;
    let lastMtime: number | null = null;
    let stopped = false;
    let cancelTimer: (() => void) | null = null;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (prepared.sessionPath && deps.activity) {
        const mtime = await deps.activity(prepared.sessionPath).catch(() => null);
        if (stopped) return;
        if (mtime !== null) {
          if (lastMtime !== null && mtime > lastMtime) signalAt.value = clock.now();
          lastMtime = mtime;
        }
      }
      const now = clock.now();
      const silent = now - signalAt.value;
      if (silent >= noticeMs && (lastNotice === null || now - lastNotice >= STUCK_NOTICE_REPEAT_MS)) {
        lastNotice = now;
        const minutes = Math.floor(silent / 60_000);
        const event = baseEvent(
          entry,
          prepared.sessionId,
          prepared.sessionName,
          "stuck_notice",
          OWNER_TEXTS.stuck(prepared.sessionName, minutes),
        );
        void emit(event);
      }
      arm();
    };
    const arm = (): void => {
      if (stopped) return;
      cancelTimer = clock.setTimer(() => {
        void tick();
      }, every);
    };
    arm();
    stuckCancels.set(entry.id, () => {
      stopped = true;
      cancelTimer?.();
    });
  }

  // ---- detached execution --------------------------------------------------------------

  async function relay(id: string, prepared: { sessionId: string; sessionName: string }): Promise<void> {
    const entry = store.get(id);
    if (!entry || entry.resultText === null) return;
    const event = baseEvent(
      entry,
      prepared.sessionId,
      prepared.sessionName,
      "run_output",
      OWNER_TEXTS.runOutput(prepared.sessionName, entry.costUsd, prepared.sessionId),
    );
    event.resultText = entry.resultText;
    event.costUsd = entry.costUsd;
    const delivered = await emit(event);
    if (delivered) {
      transition(id, { state: "relayed", resultRelayedAt: clock.now() });
      // Handing back to the owner ends this session's divergence notice and its "cannot tell" notice.
      flags.setLiveOverride(prepared.sessionId, null, clock.now());
      headsUpShown.delete(prepared.sessionId);
    } else {
      transition(id, { state: "completed_not_relayed" });
    }
  }

  async function finalize(
    id: string,
    prepared: PreparedDelegation,
    outcome: { result: ClaudeRunResult } | { error: unknown },
  ): Promise<void> {
    const cancelled = cancelRequested.delete(id);
    if ("result" in outcome && outcome.result.ok) {
      const result = outcome.result;
      const sessionId = prepared.mode === "fork" ? result.sessionId : prepared.sessionId;
      transition(id, {
        state: "completed",
        endedAt: clock.now(),
        costUsd: result.costUsdDelta,
        resultText: deps.wrapResult(result.text, sessionId),
      });
      await relay(id, { sessionId, sessionName: prepared.sessionName });
      return;
    }
    const result = "result" in outcome ? outcome.result : null;
    let failureClass: DelegationFailureClass = "crashed";
    if (cancelled || result?.failure === "killed") failureClass = cancelled ? "cancelled" : "crashed";
    else if (result?.failure && FAILURE_BY_RUNNER[result.failure])
      failureClass = FAILURE_BY_RUNNER[result.failure] as DelegationFailureClass;
    const entry = transition(id, {
      state: "failed",
      failureClass,
      endedAt: clock.now(),
      costUsd: result?.costUsdDelta ?? null,
    });
    const name = prepared.sessionName;
    const text =
      failureClass === "budget"
        ? OWNER_TEXTS.failedBudget(name, deps.limits.maxBudgetUsd, entry.costUsd)
        : failureClass === "turns"
          ? OWNER_TEXTS.failedTurns(name, deps.limits.maxTurns)
          : failureClass === "cancelled"
            ? OWNER_TEXTS.failedCancelled(name)
            : OWNER_TEXTS.failedGeneric(name, result?.failure ?? "internal error");
    const event = baseEvent(entry, prepared.sessionId, name, "run_failed", text);
    event.failureClass = failureClass;
    event.costUsd = entry.costUsd;
    await emit(event);
  }

  function drive(id: string, prepared: PreparedDelegation, lock: ProcessLock, meta: RunMeta): void {
    const controller = new AbortController();
    controllers.set(id, controller);
    const entry = transition(id, { state: "started", startedAt: clock.now() });
    const signalAt = { value: clock.now() };
    watchStuck(entry, prepared, signalAt);

    // Notice: the token is born with the run and dies with the process; a muted session gets no preamble and no token.
    const notify = deps.notify;
    const muted = !notify?.config.enabled || flags.get(prepared.sessionId).notifyMuted;
    let notifyServer: NotifyServerSpec | undefined;
    if (notify && !muted) {
      const token = notify.registry.issue({
        delegationId: id,
        sessionId: prepared.sessionId,
        sessionName: prepared.sessionName,
        sessionCode: code(prepared.sessionId),
        assistantRunId: meta.assistantRunId,
        depth: meta.depth,
      });
      notifyServer = buildNotifyServerSpec({
        command: notify.serverCommand,
        ...(notify.serverBaseArgs ? { baseArgs: notify.serverBaseArgs } : {}),
        token,
        ...(notify.home ? { home: notify.home } : {}),
      });
    }
    const prompt = prependNotifyPreamble(prepared.prompt, { runId: id, muted: muted });

    const job = (async (): Promise<void> => {
      let outcome: { result: ClaudeRunResult } | { error: unknown };
      try {
        const result = await deps.execute({
          runId: id,
          prepared,
          prompt,
          ...(notifyServer ? { notifyServer } : {}),
          extraAllowedTools: notifyServer ? [NOTIFY_QUALIFIED_TOOL] : [],
          signal: controller.signal,
          onLaunchMode: (mode) => {
            try {
              store.update(id, { unlocked: mode === "bypass" });
            } catch (err) {
              deps.logger?.warn({ delegationId: id, err: String(err) }, "could not record the launch mode");
            }
          },
          onSpawn: (pid) => {
            signalAt.value = clock.now();
            void (async () => {
              try {
                await lock.setChildPid(pid);
                store.update(id, { pid, pidStarted: await deps.probe.token(pid) });
              } catch (err) {
                deps.logger?.warn({ delegationId: id, err: String(err) }, "could not record the run pid");
              }
            })();
          },
          onSignal: () => {
            signalAt.value = clock.now();
          },
        });
        outcome = { result };
      } catch (error) {
        outcome = { error };
      }
      stuckCancels.get(id)?.();
      stuckCancels.delete(id);
      controllers.delete(id);
      // The process exited: the token only lasts the final-report grace period; a cancel or a launch failure revokes it now.
      const launchFailed =
        "result" in outcome &&
        (outcome.result.failure === "spawn_error" || outcome.result.failure === "binary_missing");
      deps.notify?.registry.endRun(
        id,
        cancelRequested.has(id) || "error" in outcome || launchFailed ? 0 : undefined,
      );
      try {
        await finalize(id, prepared, outcome);
      } catch (err) {
        deps.logger?.warn({ delegationId: id, err: String(err) }, "delegation finalize failed");
      } finally {
        await lock.release().catch(() => undefined);
      }
    })();
    running.add(job);
    void job.finally(() => running.delete(job));
  }

  // ---- acceptance -----------------------------------------------------------------------

  async function acceptNew(req: AcceptRequest, key: string): Promise<DelegationAcceptance> {
    const depth = nextDelegationDepth(req.parentDepth ?? null);
    if (deps.notify && exceedsMaxDepth(depth, deps.notify.config.maxDepth)) {
      throw new SessionsError("DELEGATION_UNAVAILABLE", "the delegation depth limit was reached", {
        depth,
        maxDepth: deps.notify.config.maxDepth,
      });
    }
    const meta: RunMeta = { depth, assistantRunId: req.assistantRunId ?? "" };
    const prepared: PreparedDelegation = {
      ...(await deps.prepare(req)),
      ...(depth > 1 ? { launchOrigin: "notify_wake" as const } : {}),
    };
    const now = clock.now();
    const lock = await locks.tryAcquire(prepared.sessionId);
    if (!lock) {
      throw new SessionsError("SESSION_BUSY", "another delegated run holds this session", {});
    }
    let handedOff = false;
    try {
      let liveness: LivenessState | null = null;
      let override = false;
      let headsUp = false;
      let riskText = false;
      if (prepared.kind === "send" && prepared.mode === "resume" && deps.detector && prepared.sessionPath) {
        const already = flags.get(prepared.sessionId).liveOverrideAt !== null;
        const result = await deps.detector.check({
          sessionId: prepared.sessionId,
          path: prepared.sessionPath,
          cwds: [...new Set([prepared.cwd, ...(prepared.sessionCwd ? [prepared.sessionCwd] : [])])],
        });
        liveness = result.state;
        const policy = deps.whenLive();
        if (already) {
          // The owner already said to continue anyway in this round: it holds until the hand-back; no repeated notice.
          override = true;
        } else if (liveness === "live") {
          if (policy === "refuse") {
            throw new SessionsError(
              "SESSION_BUSY",
              "the session looks open on the owner's computer and the policy refuses to continue",
              {},
            );
          }
          if (policy === "warn") {
            const entry: DelegationEntry = newEntry(prepared, key, now, "awaiting_handoff", meta.depth);
            store.insert(entry);
            log(entry, "state");
            awaiting.set(entry.id, { prepared, liveness, meta });
            await lock.release();
            handedOff = true;
            void emit(
              baseEvent(
                entry,
                prepared.sessionId,
                prepared.sessionName,
                "awaiting_handoff",
                OWNER_TEXTS.awaitingHandoff(prepared.sessionName),
              ),
            );
            return acceptance(entry, prepared, liveness, false);
          }
          // policy === "force"
          override = true;
          riskText = true;
        } else if (liveness === "unknown" && !headsUpShown.has(prepared.sessionId)) {
          headsUp = true;
        }
      }
      const entry = newEntry(prepared, key, now, "queued", meta.depth);
      if (override) entry.liveOverride = true;
      store.insert(entry);
      log(entry, "state");
      if (riskText) flags.setLiveOverride(prepared.sessionId, now, now);
      const accepted = acceptance(entry, prepared, liveness, false);
      handedOff = true;
      drive(entry.id, prepared, lock, meta);
      if (riskText) {
        void emit(
          baseEvent(
            entry,
            prepared.sessionId,
            prepared.sessionName,
            "live_override",
            OWNER_TEXTS.liveOverrideRisk(),
          ),
        );
      }
      if (headsUp) {
        headsUpShown.add(prepared.sessionId);
        void emit(
          baseEvent(
            entry,
            prepared.sessionId,
            prepared.sessionName,
            "heads_up",
            OWNER_TEXTS.headsUp(prepared.sessionName),
          ),
        );
      }
      return accepted;
    } finally {
      if (!handedOff) await lock.release().catch(() => undefined);
    }
  }

  function newEntry(
    prepared: PreparedDelegation,
    key: string,
    now: number,
    state: DelegationState,
    depth: number,
  ): DelegationEntry {
    const id = `delegation-${deps.newId()}`;
    return {
      id,
      kind: prepared.kind,
      targetSessionId: prepared.sessionId,
      mode: prepared.mode,
      delegated: prepared.delegated,
      runId: id,
      state,
      failureClass: null,
      liveOverride: false,
      idemKey: key,
      pid: null,
      pidStarted: null,
      queuedAt: now,
      startedAt: now,
      endedAt: null,
      resultText: null,
      resultRelayedAt: null,
      costUsd: null,
      unlocked: false,
      unlockId: null,
      depth,
    };
  }

  function dedupeKey(req: AcceptRequest): string {
    if (req.idempotencyKey !== undefined) {
      if (!isCallerKey(req.idempotencyKey)) {
        throw new SessionsError("INVALID_REQUEST", "idempotencyKey must be 8 to 128 safe characters");
      }
      return req.idempotencyKey;
    }
    return hashKey([
      req.kind,
      req.sessionId ?? req.projectDir ?? "",
      req.mode ?? "",
      req.name ?? "",
      req.text,
    ]);
  }

  async function accept(req: AcceptRequest): Promise<DelegationAcceptance> {
    const key = dedupeKey(req);
    const inflight = inflightAccept.get(key);
    if (inflight) return inflight;
    const run = (async (): Promise<DelegationAcceptance> => {
      const existing = store.findByIdem(key, clock.now() - windowMs);
      if (existing && existing.state !== "failed" && existing.state !== "timed_out_unknown") {
        const info = await deps
          .describeSession(existing.targetSessionId ?? "")
          .catch(() => ({ name: "unnamed", path: null }));
        return acceptance(
          existing,
          { sessionId: existing.targetSessionId ?? "", sessionName: info.name },
          null,
          true,
        );
      }
      return acceptNew(req, key);
    })();
    inflightAccept.set(key, run);
    try {
      return await run;
    } finally {
      inflightAccept.delete(key);
    }
  }

  async function proceed(delegationId: string, answer: HandoffAnswer): Promise<DelegationAcceptance> {
    const pending = awaiting.get(delegationId);
    const entry = store.get(delegationId);
    if (!pending || !entry || entry.state !== "awaiting_handoff") {
      throw new SessionsError("INVALID_REQUEST", "this delegation is not waiting for a hand-off answer");
    }
    const { prepared } = pending;
    const lock = await locks.tryAcquire(prepared.sessionId);
    if (!lock) throw new SessionsError("SESSION_BUSY", "another delegated run holds this session", {});
    awaiting.delete(delegationId);
    const now = clock.now();
    let riskText = false;
    if (answer === "force") {
      const first = flags.get(prepared.sessionId).liveOverrideAt === null;
      if (first) {
        flags.setLiveOverride(prepared.sessionId, now, now);
        riskText = true;
      }
      store.update(delegationId, { liveOverride: true });
    }
    const current = store.get(delegationId) as DelegationEntry;
    const accepted = acceptance(current, prepared, pending.liveness, false);
    drive(delegationId, prepared, lock, pending.meta);
    if (riskText) {
      void emit(
        baseEvent(
          current,
          prepared.sessionId,
          prepared.sessionName,
          "live_override",
          OWNER_TEXTS.liveOverrideRisk(),
        ),
      );
    }
    return { ...accepted, state: "started", phrase: delegationStatePhrase("started") };
  }

  async function cancel(delegationId: string): Promise<boolean> {
    const controller = controllers.get(delegationId);
    if (controller) {
      cancelRequested.add(delegationId);
      controller.abort();
      return true;
    }
    const pending = awaiting.get(delegationId);
    if (pending) {
      awaiting.delete(delegationId);
      const entry = transition(delegationId, {
        state: "failed",
        failureClass: "cancelled",
        endedAt: clock.now(),
      });
      void emit(
        baseEvent(
          entry,
          pending.prepared.sessionId,
          pending.prepared.sessionName,
          "run_failed",
          OWNER_TEXTS.failedCancelled(pending.prepared.sessionName),
        ),
      );
      return true;
    }
    return false;
  }

  async function reconcile(): Promise<void> {
    const rows = store.listByStates(["queued", "started", "awaiting_handoff"]);
    for (const row of rows) {
      if (controllers.has(row.id) || awaiting.has(row.id)) continue; // alive in this daemon
      const sessionId = row.targetSessionId ?? "";
      const info = await deps.describeSession(sessionId).catch(() => ({ name: "unnamed", path: null }));
      if (row.state === "awaiting_handoff") {
        const next = transition(row.id, { state: "failed", failureClass: "cancelled", endedAt: clock.now() });
        await emit(
          baseEvent(next, sessionId, info.name, "delegation_timeout", OWNER_TEXTS.lostHandoff(info.name)),
        );
        continue;
      }
      if (row.pid !== null && (await deps.probe.alive(row.pid, row.pidStarted))) continue;
      const finalAnswer =
        info.path && deps.inspectFinalAnswer
          ? await deps.inspectFinalAnswer(info.path).catch(() => null)
          : null;
      const next = transition(row.id, { state: "timed_out_unknown", endedAt: clock.now() });
      await emit(
        baseEvent(
          next,
          sessionId,
          info.name,
          "delegation_timeout",
          OWNER_TEXTS.timedOut(info.name, finalAnswer),
        ),
      );
    }
  }

  async function retryNotRelayed(): Promise<number> {
    let relayed = 0;
    for (const row of store.listByStates(["completed_not_relayed"])) {
      const sessionId = row.targetSessionId ?? "";
      const info = await deps.describeSession(sessionId).catch(() => ({ name: "unnamed", path: null }));
      await relay(row.id, { sessionId, sessionName: info.name });
      if (store.get(row.id)?.state === "relayed") relayed++;
    }
    return relayed;
  }

  return {
    accept,
    proceed,
    cancel,
    reconcile,
    retryNotRelayed,
    get: (id) => {
      const row = store.get(id);
      return row ? recordOf(row) : null;
    },
    describe: (id) => {
      const row = store.get(id);
      if (!row) return null;
      return {
        record: recordOf(row),
        phrase: delegationStatePhrase(row.state),
        sessionCode: code(row.targetSessionId ?? ""),
      };
    },
    stop: () => {
      for (const c of controllers.values()) c.abort();
    },
    idle: async () => {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
  };
}
