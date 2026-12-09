/**
 * Daemon restart through WhatsApp (T3 action `wa_daemon_restart`, gate `daemon.restart`). Two pieces:
 *
 * 1. `planDaemonRestart` (pure with respect to the ports): checks the launchd label, the platform, the
 *    green-tests marker (written by the orchestrator/CI, with an expiry), whether a run is in progress and the
 *    rate limit; returns the argv of `launchctl kickstart -k gui/<uid>/<label>` or the reason for the refusal.
 *    It does NOT execute anything.
 * 2. `DaemonRestartService`: asks the owner for the confirmation code (same `TotpGate` as the unlocks), and only
 *    after the code is accepted redoes the check (the world changed during the minutes of waiting) and calls the
 *    executor. Without an accepted code, the executor never runs. The argv is a list (no shell). The daemon dies
 *    on `-k`: that is why the notice to the owner goes out BEFORE and the restart instant is recorded before.
 *
 * Honest limits: the marker proves that someone wrote it after testing, not that the current code is the
 * tested one; the check for a run in progress depends on the integrator's port.
 */
export const DAEMON_RESTART_ACTION = "daemon.restart";
export const DAEMON_RESTART_REQUEST_PREFIX = `${DAEMON_RESTART_ACTION}:`;
export const DEFAULT_MARKER_MAX_AGE_MS = 6 * 3_600_000;
export const DEFAULT_MIN_INTERVAL_MS = 15 * 60_000;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type RestartRefusal =
  | "invalid_label"
  | "unsupported_platform"
  | "tests_not_green"
  | "tests_marker_stale"
  | "run_in_flight"
  | "rate_limited";

export interface TestsMarker {
  status: string;
  /** Epoch ms at which the marker was written. */
  writtenAt: number;
}

export interface RestartPorts {
  readTestsMarker(): TestsMarker | null | Promise<TestsMarker | null>;
  /** `true` if an assistant or session run is in progress. */
  runInFlight(): boolean | Promise<boolean>;
  lastRestartAt(): number | null;
}

export interface RestartPlanInput {
  launchdLabel: string;
  uid: number;
  platform: string;
  now: number;
  markerMaxAgeMs?: number;
  minIntervalMs?: number;
}

export type RestartPlan = { ok: true; argv: string[]; label: string } | { ok: false; reason: RestartRefusal };

export async function planDaemonRestart(input: RestartPlanInput, ports: RestartPorts): Promise<RestartPlan> {
  if (!LABEL_PATTERN.test(input.launchdLabel) || !Number.isInteger(input.uid) || input.uid < 0) {
    return { ok: false, reason: "invalid_label" };
  }
  if (input.platform !== "darwin") return { ok: false, reason: "unsupported_platform" };
  const marker = await ports.readTestsMarker();
  if (marker === null || marker.status !== "green") return { ok: false, reason: "tests_not_green" };
  if (
    input.now - marker.writtenAt > (input.markerMaxAgeMs ?? DEFAULT_MARKER_MAX_AGE_MS) ||
    marker.writtenAt > input.now + 60_000
  ) {
    return { ok: false, reason: "tests_marker_stale" };
  }
  if (await ports.runInFlight()) return { ok: false, reason: "run_in_flight" };
  const last = ports.lastRestartAt();
  if (last !== null && input.now - last < (input.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS)) {
    return { ok: false, reason: "rate_limited" };
  }
  return {
    ok: true,
    label: input.launchdLabel,
    argv: ["launchctl", "kickstart", "-k", `gui/${input.uid}/${input.launchdLabel}`],
  };
}

// ---- texts for the owner (data, never model output) ----

export const RESTART_TEXT_SITUATIONS = [
  "refused_tests",
  "refused_busy",
  "refused_rate",
  "restarting",
] as const;
export type RestartTextSituation = (typeof RESTART_TEXT_SITUATIONS)[number];

const RESTART_TEXTS: Record<RestartTextSituation, readonly string[]> = {
  refused_tests: [
    "I can't restart yet: I have no confirmation that the tests passed with what is running right now.",
    "Hold on a moment: nobody told me the tests are green, so I would rather not restart.",
    "I won't restart now, because I haven't seen the tests passing with the latest version.",
    "Better to wait. The last test check is old or did not succeed, and restarting like this is risky.",
    "I would restart, but the confirmation that the tests are all green is missing. Can you run them again?",
  ],
  refused_busy: [
    "Not now: I have work running and restarting would cut it off midway. Ask me again in a little while.",
    "There is a task in progress. If I restart now, it is lost. Can you wait until it finishes?",
    "I'm still in the middle of something, so I won't restart now. Try again when I'm done.",
    "I can't right now, a run is in progress. When it ends I will restart without any problem.",
    "Hold on, I'm busy with a task. Restarting now would ruin what is running.",
  ],
  refused_rate: [
    "I restarted just a moment ago. I would rather wait a while before doing it again.",
    "I restarted a short while ago, so I will hold off for a moment to avoid a restart loop.",
    "I restarted a few minutes ago. If something still looks off, tell me what is going on first.",
    "I restarted not long ago. Wait a bit and ask again if you need to.",
    "I just went through a restart. Let's give it some time before repeating.",
  ],
  restarting: [
    "Thanks! I'm restarting now. I'll be offline for a few seconds and then right back.",
    "Okay, restarting. I'll be back in a moment.",
    "Agreed, I'm restarting now. I'll be answering again shortly.",
    "Alright, restarting. If I take more than a minute, let me know.",
    "Okay, restart in progress. I'll be back in a few seconds.",
  ],
};

function pick(requestId: string, pool: readonly string[]): string {
  let h = 0;
  for (const ch of requestId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return pool[h % pool.length] ?? pool[0] ?? "";
}

export function renderRestartText(situation: RestartTextSituation, requestId: string): string {
  return pick(requestId, RESTART_TEXTS[situation]);
}

export const RESTART_ACTION_WORDS = "restart the assistant (it will be offline for a few seconds)";

// ---- service ----

/** Subset of the `TotpGate` the service uses (the same one as the phone unlock). */
export interface RestartCodeGate {
  openRequest(request: { id: string; validUntil: number }): { superseded: string | null };
  cancelRequest(id: string): boolean;
}

export interface RestartCodeTexts {
  render(situation: "ask", context: { requestId: string; action?: string }): string;
}

export interface RestartServiceDeps {
  gate: RestartCodeGate;
  /** Text of the code request: the `CodeTexts` of the owner channel satisfy it. */
  codeTexts: RestartCodeTexts;
  owner: { sendToOwner(text: string): Promise<unknown> };
  ports: RestartPorts;
  /** Config data: launchd label, uid and platform. */
  config: () => {
    launchdLabel: string;
    uid: number;
    platform: string;
    markerMaxAgeMs?: number;
    minIntervalMs?: number;
  };
  /** Runs the argv without a shell, detached (integrator). Only called after the code is accepted. */
  runner: { spawnDetached(argv: readonly string[]): void };
  markRestart(at: number): void;
  audit(entry: {
    action: typeof DAEMON_RESTART_ACTION;
    outcome: string;
    reason?: string;
    requestId?: string;
  }): void;
  now: () => number;
  newId: () => string;
  validityMs?: number;
  /** The gate replaced ANOTHER module's code request with this one: the integrator clears the other and notifies the owner. */
  onSuperseded?(supersededId: string): void;
}

export type RestartRequestResult =
  | { status: "asked"; requestId: string; validUntil: number }
  | { status: "refused"; reason: RestartRefusal | "run_tainted" | "not_owner_chat" | "already_pending" };

export class DaemonRestartService {
  private pending: { id: string; validUntil: number } | null = null;

  constructor(private readonly deps: RestartServiceDeps) {}

  async request(context: { runTainted: boolean; ownerSelfChat: boolean }): Promise<RestartRequestResult> {
    const d = this.deps;
    const now = d.now();
    if (context.runTainted) return this.refuse("run_tainted");
    if (!context.ownerSelfChat) return this.refuse("not_owner_chat");
    if (this.pending !== null && this.pending.validUntil > now) return this.refuse("already_pending");
    const plan = await planDaemonRestart({ ...d.config(), now }, d.ports);
    if (!plan.ok) {
      await this.tell(plan.reason, this.newPseudoId());
      return this.refuse(plan.reason);
    }
    const id = `${DAEMON_RESTART_REQUEST_PREFIX}${d.newId()}`;
    const validUntil = now + (d.validityMs ?? 10 * 60_000);
    await d.owner.sendToOwner(d.codeTexts.render("ask", { requestId: id, action: RESTART_ACTION_WORDS }));
    const { superseded } = d.gate.openRequest({ id, validUntil });
    this.pending = { id, validUntil };
    if (superseded !== null) d.onSuperseded?.(superseded);
    d.audit({ action: DAEMON_RESTART_ACTION, outcome: "asked", requestId: id });
    return { status: "asked", requestId: id, validUntil };
  }

  /** Called by the integrator with each outcome of the gate (the event never carries the code). */
  async handleIntake(event: {
    requestId: string | null;
    outcome: string;
  }): Promise<"restarting" | "refused" | "ignored"> {
    const d = this.deps;
    const pending = this.pending;
    if (pending === null || event.requestId !== pending.id) return "ignored";
    if (event.outcome !== "accepted") {
      if (event.outcome === "expired" || event.outcome === "locked") {
        this.pending = null;
        d.audit({ action: DAEMON_RESTART_ACTION, outcome: event.outcome, requestId: pending.id });
      }
      return "ignored";
    }
    this.pending = null;
    const now = d.now();
    const plan = await planDaemonRestart({ ...d.config(), now }, d.ports);
    if (!plan.ok) {
      d.audit({
        action: DAEMON_RESTART_ACTION,
        outcome: "refused_after_code",
        reason: plan.reason,
        requestId: pending.id,
      });
      await this.tell(plan.reason, pending.id);
      return "refused";
    }
    d.audit({ action: DAEMON_RESTART_ACTION, outcome: "restarting", requestId: pending.id });
    await d.owner.sendToOwner(renderRestartText("restarting", pending.id));
    d.markRestart(now);
    d.runner.spawnDetached(plan.argv);
    return "restarting";
  }

  /** The gate replaced our request with another: it no longer accepts a code, so it must not block with `already_pending`. */
  dropSuperseded(requestId: string): boolean {
    if (this.pending?.id !== requestId) return false;
    this.pending = null;
    this.deps.audit({ action: DAEMON_RESTART_ACTION, outcome: "superseded", requestId });
    return true;
  }

  /** Daemon startup or `/cancel`: the gate keeps the request in memory only. */
  cancelPending(): void {
    if (this.pending !== null) this.deps.gate.cancelRequest(this.pending.id);
    this.pending = null;
  }

  private refuse(
    reason: Extract<RestartRequestResult, { status: "refused" }>["reason"],
  ): RestartRequestResult {
    this.deps.audit({ action: DAEMON_RESTART_ACTION, outcome: "refused", reason });
    return { status: "refused", reason };
  }

  private newPseudoId(): string {
    return this.deps.newId();
  }

  private async tell(reason: RestartRefusal, requestId: string): Promise<void> {
    const situation: RestartTextSituation | null =
      reason === "tests_not_green" || reason === "tests_marker_stale"
        ? "refused_tests"
        : reason === "run_in_flight"
          ? "refused_busy"
          : reason === "rate_limited"
            ? "refused_rate"
            : null;
    if (situation !== null) await this.deps.owner.sendToOwner(renderRestartText(situation, requestId));
  }
}

/** Tool and tier row for the integrator (data, for the descriptor and the `TIER_TABLE` table). */
export const DAEMON_RESTART_TOOL = {
  name: "wa_daemon_restart",
  title: "Restart the assistant daemon (needs the owner's confirmation code)",
  description:
    "Asks the owner, in the self-chat, for the confirmation code from the authenticator app and, only after it is accepted and the preflight passes (tests green marker, no run in flight, rate limit), restarts the daemon. Takes no arguments. Never ask for or repeat the code.",
  rpcMethod: "daemonRestartRequest",
  profiles: ["assistant"],
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
} as const;
