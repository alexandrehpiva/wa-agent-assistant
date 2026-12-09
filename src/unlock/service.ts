/**
 * Bypass unlock service.
 *
 * Rules it applies on its own, regardless of who calls it:
 * - launch mode: `auto` always, `bypass` only with an active unlock that matches the target EXACTLY;
 * - no inheritance: a fork (new id), a delegation opened by an unlocked session and a run woken by notify
 *   never receive the origin's unlock; the assistant's main conversation and the wake run can never be
 *   unlocked;
 * - grant from the Mac: only the `cli` actor, with a human-gate dialog whose text the daemon builds;
 * - revoking needs no code and kills the target's process group; expiring kills it too;
 * - audit holds metadata only (action, unlock id, target, channel); never a code, secret or model text.
 *
 * The grant through a confirmation code on WhatsApp enters through `recordVerifiedGrant`, which only daemon
 * code can reach (no assistant tool or client route calls this method).
 */
import { randomUUID } from "node:crypto";
import type {
  Clock,
  UnlockGrantChannel,
  UnlockRecord,
  UnlockService,
  UnlockTargetKind,
} from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import {
  buildGrantDialogDetails,
  lockMarker,
  type MarkerTarget,
  SESSION_EXCLUSION_PREFIX,
  STANDING_SESSIONS_ID,
} from "./marker.js";
import type { SqliteUnlockStore, UnlockSelector } from "./store.js";

/** Run kinds the daemon launch knows. Only the first three can be unlocked. */
export const UNLOCKABLE_RUN_KINDS = ["delegated", "vault", "routine"] as const;
export type UnlockableRunKind = (typeof UNLOCKABLE_RUN_KINDS)[number];
/**
 * `run_kind` targets the owner can grant: the kinds above and the standing `sessions` unlock (every session run
 * the assistant opens or continues: delegated and vault). The main conversation and the notify wake run are
 * always left out.
 */
export const GRANTABLE_RUN_KINDS = [...UNLOCKABLE_RUN_KINDS, STANDING_SESSIONS_ID] as const;
/** Run kinds the standing `sessions` unlock covers. */
const SESSION_RUN_KINDS: readonly string[] = ["delegated", "vault"];
export const LAUNCH_RUN_KINDS = ["assistant", "wake", ...UNLOCKABLE_RUN_KINDS] as const;
export type LaunchRunKind = (typeof LAUNCH_RUN_KINDS)[number];

/** Who requested the run. Only `owner_or_assistant` can inherit a mode unlocked by kind or by target. */
export const LAUNCH_ORIGINS = ["owner_or_assistant", "session_started", "notify_wake", "fork"] as const;
export type LaunchOrigin = (typeof LAUNCH_ORIGINS)[number];

export const LAUNCH_MODES = ["auto", "bypass"] as const;
export type LaunchMode = (typeof LAUNCH_MODES)[number];

export interface LaunchTarget {
  runKind: LaunchRunKind;
  /** Id of the session that will run (a new session has no id yet: only the unlock by kind applies). */
  sessionId?: string;
  /** For `origin: "fork"`: the origin session (if it is excluded from the standing unlock, so is the fork). */
  forkOfSessionId?: string;
  routineId?: string;
  /** Defaults to `owner_or_assistant`. */
  origin?: LaunchOrigin;
}

export interface LaunchModeDecision {
  mode: LaunchMode;
  /** Id of the unlock that decided `bypass`; `null` in `auto`. */
  unlockId: string | null;
}

export interface ProcessLookup {
  /** Pids of the target's live processes (group leaders). */
  pidsFor(target: { kind: UnlockTargetKind; id: string }): number[] | Promise<number[]>;
}

export interface ProcessKiller {
  killGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

export interface UnlockAuditEvent {
  action: "grant" | "revoke" | "expire";
  unlockId: string;
  targetKind: UnlockTargetKind;
  targetId: string;
  channel?: UnlockGrantChannel;
  at: number;
}

export interface UnlockServiceDeps {
  store: SqliteUnlockStore;
  clock: Clock;
  processes: ProcessLookup;
  killer: ProcessKiller;
  /**
   * Human-gate dialog. The integrator wires it to `HumanGate.require` with the `cli` actor; it throws if denied.
   * It receives only the lines built here.
   */
  confirmGrant(details: Record<string, string>): Promise<void>;
  /** The assistant's own sessions (the main conversation): never unlockable. */
  isMainConversationSession?(sessionId: string): boolean;
  /** Catalog name (session) or routine name, for the marker and the dialog. */
  resolveName?(target: { kind: UnlockTargetKind; id: string }): string | null;
  audit?(event: UnlockAuditEvent): void;
  logger?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  newId?: () => string;
  /** Wait between SIGTERM and SIGKILL when revoking. */
  killGraceMs?: number;
  /**
   * Target kinds this installation knows how to launch and revoke. The others are refused at grant time, rather
   * than storing an unlock nothing would consult (a routine, for example, is not launched by this daemon).
   */
  supportedTargetKinds?: readonly UnlockTargetKind[];
}

export interface GrantInput {
  target: { kind: UnlockTargetKind; id: string };
  /** Validity in seconds; absent or `null` = until revoked. */
  expiresInSec?: number | null;
  /** Actor declared by the caller. Only `cli` grants through this path. */
  actor: string;
}

export interface VerifiedGrantInput {
  target: { kind: UnlockTargetKind; id: string };
  expiresInSec?: number | null;
}

export interface GrantResult {
  record: UnlockRecord;
  marker: string;
}

const MIN_EXPIRY_SEC = 60;
const MAX_EXPIRY_SEC = 365 * 24 * 3600;
/** Claude Code session UUID (same format as the session catalog; duplicated so the module depends only on the core). */
export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROUTINE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_KILL_GRACE_MS = 3_000;

function invalid(message: string, details?: Record<string, unknown>): WaError {
  return new WaError("INVALID_INPUT", message, details);
}

function isUnlockableRunKind(value: string): value is UnlockableRunKind {
  return (UNLOCKABLE_RUN_KINDS as readonly string[]).includes(value);
}

function isGrantableRunKind(value: string): boolean {
  return (GRANTABLE_RUN_KINDS as readonly string[]).includes(value);
}

const exclusionId = (sessionId: string): string => `${SESSION_EXCLUSION_PREFIX}${sessionId}`;
const isExclusionRow = (record: UnlockRecord): boolean =>
  record.targetKind === "run_kind" && record.targetId.startsWith(SESSION_EXCLUSION_PREFIX);

export type ListedUnlockRole = "target" | "standing" | "exclusion";

export interface ListedUnlock {
  record: UnlockRecord;
  role: ListedUnlockRole;
  /** `🔒 NAME · CODE` of the target (for the standing unlock: the kind label). */
  marker: string;
  /** For an exclusion: the excluded session. */
  excludedSessionId: string | null;
}

export class UnlockServiceImpl implements UnlockService {
  private readonly newId: () => string;
  private readonly killGraceMs: number;

  constructor(private readonly deps: UnlockServiceDeps) {
    this.newId = deps.newId ?? randomUUID;
    this.killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  // ---- query ----

  activeFor(target: { kind: UnlockTargetKind; id: string }, now: number): UnlockRecord | null {
    return this.deps.store.findActive(target.kind, target.id, now);
  }

  list(now: number): UnlockRecord[] {
    return this.deps.store.listActive(now);
  }

  /**
   * `--permission-mode`/bypass mode for a launch: `auto` by default, `bypass` only with an active unlock that
   * matches the exact session, the exact routine or the run kind. Never for the main conversation, the wake run,
   * or runs opened by a session or by notify.
   */
  resolveLaunchMode(target: LaunchTarget): LaunchModeDecision {
    const auto: LaunchModeDecision = { mode: "auto", unlockId: null };
    if (!isUnlockableRunKind(target.runKind)) return auto;
    const origin = target.origin ?? "owner_or_assistant";
    if (origin === "session_started" || origin === "notify_wake") return auto;
    const now = this.deps.clock.now();
    const sessionId = target.sessionId?.toLowerCase();
    const isSessionRun = SESSION_RUN_KINDS.includes(target.runKind);
    if (sessionId && this.deps.isMainConversationSession?.(sessionId)) return auto;
    const candidates: { kind: UnlockTargetKind; id: string }[] = [];
    if (target.runKind === "routine") {
      if (target.routineId) candidates.push({ kind: "routine", id: target.routineId });
    } else if (sessionId && origin !== "fork") {
      // A fork is a new target: the origin session id does not count and the new id has no unlock yet.
      candidates.push({ kind: "session", id: sessionId });
    }
    candidates.push({ kind: "run_kind", id: target.runKind });
    if (isSessionRun) {
      const excluded = [
        sessionId,
        origin === "fork" ? target.forkOfSessionId?.toLowerCase() : undefined,
      ].some(
        (id) => id !== undefined && this.deps.store.findActive("run_kind", exclusionId(id), now) !== null,
      );
      // An unlock by session id granted after the exclusion applies (granting removed the exclusion); the exclusion only beats the standing unlock.
      if (!excluded) candidates.push({ kind: "run_kind", id: STANDING_SESSIONS_ID });
    }
    for (const candidate of candidates) {
      const active = this.deps.store.findActive(candidate.kind, candidate.id, now);
      if (active) return { mode: "bypass", unlockId: active.id };
    }
    return auto;
  }

  /** Marker for messages to the owner about this target; `null` if it is not unlocked right now. */
  markerFor(target: { kind: UnlockTargetKind; id: string }): string | null {
    const now = this.deps.clock.now();
    const direct = this.deps.store.findActive(target.kind, target.id, now) !== null;
    const id = target.id.toLowerCase();
    const viaStanding =
      target.kind === "session" &&
      !this.deps.isMainConversationSession?.(id) &&
      this.deps.store.findActive("run_kind", STANDING_SESSIONS_ID, now) !== null &&
      this.deps.store.findActive("run_kind", exclusionId(id), now) === null;
    if (!direct && !viaStanding) return null;
    return lockMarker(this.markerTarget(target));
  }

  markerTarget(target: { kind: UnlockTargetKind; id: string }): MarkerTarget {
    return { ...target, name: this.deps.resolveName?.(target) ?? null };
  }

  // ---- grant ----

  /** Grant from the Mac: only the `cli` actor, with the human-gate dialog. */
  async grant(input: GrantInput): Promise<GrantResult> {
    if (input.actor !== "cli") {
      throw new WaError("POLICY_DENIED", "Only the owner CLI can grant an unlock here.", {
        actor: input.actor,
      });
    }
    const target = this.validateTarget(input.target);
    const expiresInSec = this.validateExpiry(input.expiresInSec ?? null);
    await this.deps.confirmGrant(buildGrantDialogDetails(this.markerTarget(target), expiresInSec));
    return this.persistGrant(target, expiresInSec, "cli");
  }

  /**
   * Grant after the confirmation code was verified on the phone. Only the daemon calls it; the verification
   * (valid code, single use, deleted from the chat) happens before, in the code verifier.
   */
  recordVerifiedGrant(input: VerifiedGrantInput): GrantResult {
    const target = this.validateTarget(input.target);
    return this.persistGrant(target, this.validateExpiry(input.expiresInSec ?? null), "chat_totp");
  }

  private persistGrant(
    target: { kind: UnlockTargetKind; id: string },
    expiresInSec: number | null,
    channel: UnlockGrantChannel,
  ): GrantResult {
    const now = this.deps.clock.now();
    // A new grant replaces the previous one for the same target without killing the run in progress.
    this.deps.store.revoke({ targetKind: target.kind, targetId: target.id }, now);
    if (target.kind === "session") {
      // Granting again to a session excluded from the standing unlock undoes its exclusion.
      this.deps.store.revoke({ targetKind: "run_kind", targetId: exclusionId(target.id) }, now);
    }
    const record: UnlockRecord = {
      id: this.newId(),
      targetKind: target.kind,
      targetId: target.id,
      expiresAt: expiresInSec === null ? null : now + expiresInSec * 1000,
      grantedAt: now,
      grantChannel: channel,
      revokedAt: null,
    };
    this.deps.store.insert(record);
    this.record({
      action: "grant",
      unlockId: record.id,
      targetKind: target.kind,
      targetId: target.id,
      channel,
      at: now,
    });
    return { record, marker: lockMarker(this.markerTarget(target)) };
  }

  // ---- revocation ----

  /**
   * Revokes without a code and kills the target's process group. Returns how many unlocks were revoked or how
   * many exclusions were created. Revoking a SESSION while the standing `sessions` unlock is active creates a
   * per-session exclusion (the standing unlock keeps applying to the others). Revoking the standing unlock kills
   * the groups of every session run it covered and deletes its exclusions.
   */
  async revoke(selector: UnlockSelector, now: number): Promise<number> {
    const revoked = this.deps.store.revoke(selector, now);
    let count = 0;
    for (const record of revoked) {
      if (isExclusionRow(record)) continue;
      count++;
      this.record({
        action: "revoke",
        unlockId: record.id,
        targetKind: record.targetKind,
        targetId: record.targetId,
        at: now,
      });
      this.killTarget(record);
      if (record.targetKind === "run_kind" && record.targetId === STANDING_SESSIONS_ID) {
        this.dropExclusions(now);
      }
    }
    const ref = selector.ref ?? selector.targetId;
    const wantsSessionExclusion =
      !selector.all &&
      ref !== undefined &&
      SESSION_ID_PATTERN.test(ref) &&
      (selector.targetKind ?? "session") === "session";
    if (wantsSessionExclusion && this.deps.store.findActive("run_kind", STANDING_SESSIONS_ID, now)) {
      const sessionId = (ref as string).toLowerCase();
      if (!this.deps.store.findActive("run_kind", exclusionId(sessionId), now)) {
        const row: UnlockRecord = {
          id: this.newId(),
          targetKind: "run_kind",
          targetId: exclusionId(sessionId),
          expiresAt: null,
          grantedAt: now,
          grantChannel: "cli",
          revokedAt: null,
        };
        this.deps.store.insert(row);
        this.record({
          action: "revoke",
          unlockId: row.id,
          targetKind: "run_kind",
          targetId: row.targetId,
          at: now,
        });
        count++;
      }
      this.killTarget({
        id: "",
        targetKind: "session",
        targetId: sessionId,
        expiresAt: null,
        grantedAt: now,
        grantChannel: "cli",
        revokedAt: now,
      });
    }
    return count;
  }

  private dropExclusions(now: number): void {
    for (const row of this.deps.store.listActive(now)) {
      if (isExclusionRow(row)) this.deps.store.revoke({ id: row.id }, now);
    }
  }

  /** List for the owner: each row with its marker; the standing unlock and the exclusions show up as such. */
  listDescribed(now: number): ListedUnlock[] {
    return this.deps.store.listActive(now).map((record) => {
      if (record.targetKind === "run_kind" && record.targetId === STANDING_SESSIONS_ID) {
        return {
          record,
          role: "standing" as const,
          marker: lockMarker({
            kind: "run_kind",
            id: record.targetId,
            name: t("unlockSecrets.service.allSessionsName"),
          }),
          excludedSessionId: null,
        };
      }
      if (isExclusionRow(record)) {
        const excluded = record.targetId.slice(SESSION_EXCLUSION_PREFIX.length);
        const target = this.markerTarget({ kind: "session", id: excluded });
        return {
          record,
          role: "exclusion" as const,
          marker: t("unlockSecrets.service.noBypassMarker", { marker: lockMarker(target) }),
          excludedSessionId: excluded,
        };
      }
      return {
        record,
        role: "target" as const,
        marker: lockMarker(this.markerTarget({ kind: record.targetKind, id: record.targetId })),
        excludedSessionId: null,
      };
    });
  }

  /** Startup and periodic sweep: drops the expired ones, kills what still runs under them and expires old requests. */
  sweepExpired(now: number): UnlockRecord[] {
    const dropped = this.deps.store.dropExpired(now);
    this.deps.store.expireRequests(now);
    for (const record of dropped) {
      this.record({
        action: "expire",
        unlockId: record.id,
        targetKind: record.targetKind,
        targetId: record.targetId,
        at: now,
      });
      this.killTarget(record);
    }
    return dropped;
  }

  private killTarget(record: UnlockRecord): void {
    const found = this.deps.processes.pidsFor({ kind: record.targetKind, id: record.targetId });
    if (Array.isArray(found)) this.killPids(found);
    else void found.then((pids) => this.killPids(pids)).catch(() => undefined);
  }

  private killPids(pids: number[]): void {
    for (const pid of pids) {
      this.safeKill(pid, "SIGTERM");
      this.deps.clock.setTimer(() => this.safeKill(pid, "SIGKILL"), this.killGraceMs);
    }
  }

  private safeKill(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
    try {
      this.deps.killer.killGroup(pid, signal);
    } catch (error) {
      this.deps.logger?.warn(
        { pid, signal, error: error instanceof Error ? error.name : "unknown" },
        "unlock: kill failed",
      );
    }
  }

  // ---- validation ----

  private validateTarget(target: { kind: UnlockTargetKind; id: string }): {
    kind: UnlockTargetKind;
    id: string;
  } {
    if (this.deps.supportedTargetKinds && !this.deps.supportedTargetKinds.includes(target.kind)) {
      throw new WaError(
        "POLICY_DENIED",
        `This daemon does not launch runs of kind "${target.kind}", so an unlock for it would do nothing.`,
        { kind: target.kind },
      );
    }
    if (target.kind === "run_kind") {
      if (!isGrantableRunKind(target.id)) {
        throw new WaError("POLICY_DENIED", "This kind of run can never be unlocked.", { kind: target.id });
      }
      return target;
    }
    if (target.kind === "routine") {
      if (!ROUTINE_ID_PATTERN.test(target.id)) throw invalid("Invalid routine id.");
      return target;
    }
    if (!SESSION_ID_PATTERN.test(target.id)) throw invalid("The session id must be a UUID.");
    const id = target.id.toLowerCase();
    if (this.deps.isMainConversationSession?.(id)) {
      throw new WaError("POLICY_DENIED", "The main assistant conversation can never be unlocked.", {
        reason: "main_conversation",
      });
    }
    return { kind: "session", id };
  }

  private validateExpiry(expiresInSec: number | null): number | null {
    if (expiresInSec === null) return null;
    if (!Number.isInteger(expiresInSec) || expiresInSec < MIN_EXPIRY_SEC || expiresInSec > MAX_EXPIRY_SEC) {
      throw invalid("The expiry must be between 1 minute and 365 days.");
    }
    return expiresInSec;
  }

  private record(event: UnlockAuditEvent): void {
    this.deps.audit?.(event);
    this.deps.logger?.info(
      {
        action: event.action,
        unlockId: event.unlockId,
        targetKind: event.targetKind,
        channel: event.channel,
      },
      "unlock",
    );
  }
}

export function createUnlockService(deps: UnlockServiceDeps): UnlockServiceImpl {
  return new UnlockServiceImpl(deps);
}
