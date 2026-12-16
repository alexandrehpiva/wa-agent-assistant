import { systemdUnitNameFor } from "../core/systemd.js";
import { t } from "../i18n/index.js";
/**
 * Daemon restart through WhatsApp (T3 action `wa_daemon_restart`, gate `daemon.restart`). Two pieces:
 *
 * 1. `planDaemonRestart` (pure with respect to the ports): checks the launchd label, the platform, the
 *    green-tests marker (written by the orchestrator/CI, with an expiry), whether a run is in progress and the
 *    rate limit; returns the argv of `launchctl kickstart -k gui/<uid>/<label>` (on Linux, when the systemd user unit
 *    exists: `systemctl --user --no-block restart <unit>`) or the reason for the refusal.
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
  /**
   * Linux only: does the systemd user unit of the daemon exist? Absent (or `false`) keeps `unsupported_platform` on
   * Linux, so a machine without the unit never gets a restart it cannot perform.
   */
  systemdUnitExists?(): boolean | Promise<boolean>;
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
  const linux = input.platform === "linux";
  if (input.platform !== "darwin" && !(linux && (await ports.systemdUnitExists?.()))) {
    return { ok: false, reason: "unsupported_platform" };
  }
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
    // `--no-block`: the unit's own cgroup is killed by the restart, including this detached `systemctl`; the job is
    // already queued in the manager by then.
    argv: linux
      ? ["systemctl", "--user", "--no-block", "restart", systemdUnitNameFor(input.launchdLabel)]
      : ["launchctl", "kickstart", "-k", `gui/${input.uid}/${input.launchdLabel}`],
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

function restartPool(situation: RestartTextSituation): readonly string[] {
  switch (situation) {
    case "refused_tests":
      return [
        t("installOps.daemonRestart.refusedTests.v1"),
        t("installOps.daemonRestart.refusedTests.v2"),
        t("installOps.daemonRestart.refusedTests.v3"),
        t("installOps.daemonRestart.refusedTests.v4"),
        t("installOps.daemonRestart.refusedTests.v5"),
      ];
    case "refused_busy":
      return [
        t("installOps.daemonRestart.refusedBusy.v1"),
        t("installOps.daemonRestart.refusedBusy.v2"),
        t("installOps.daemonRestart.refusedBusy.v3"),
        t("installOps.daemonRestart.refusedBusy.v4"),
        t("installOps.daemonRestart.refusedBusy.v5"),
      ];
    case "refused_rate":
      return [
        t("installOps.daemonRestart.refusedRate.v1"),
        t("installOps.daemonRestart.refusedRate.v2"),
        t("installOps.daemonRestart.refusedRate.v3"),
        t("installOps.daemonRestart.refusedRate.v4"),
        t("installOps.daemonRestart.refusedRate.v5"),
      ];
    case "restarting":
      return [
        t("installOps.daemonRestart.restarting.v1"),
        t("installOps.daemonRestart.restarting.v2"),
        t("installOps.daemonRestart.restarting.v3"),
        t("installOps.daemonRestart.restarting.v4"),
        t("installOps.daemonRestart.restarting.v5"),
      ];
  }
}

function pick(requestId: string, pool: readonly string[]): string {
  let h = 0;
  for (const ch of requestId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return pool[h % pool.length] ?? pool[0] ?? "";
}

export function renderRestartText(situation: RestartTextSituation, requestId: string): string {
  return pick(requestId, restartPool(situation));
}

export function restartActionWords(): string {
  return t("installOps.daemonRestart.restartActionWords");
}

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
    await d.owner.sendToOwner(d.codeTexts.render("ask", { requestId: id, action: restartActionWords() }));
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
