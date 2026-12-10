/**
 * Collects the real daemon state for the prompt's `<daemon_state>` block (T2): active unlocks, open code
 * request, inbox, default session mode and the latest actions (grants, withdrawals, expired requests). Only
 * reads the daemon's own tables and configuration; never the typed code nor the request's code.
 */
import {
  buildDaemonStateBlock,
  type DaemonStateAction,
  type DaemonStateGrant,
} from "../agent/daemon-state.js";
import type { Clock, UnlockRecord } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { STANDING_SESSIONS_ID, sanitizeDisplayName } from "../unlock/marker.js";
import type { UnlockServiceImpl } from "../unlock/service.js";
import type { SqliteUnlockStore } from "../unlock/store.js";

/** Window of the summary's "latest actions". */
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface DaemonStateSourceDeps {
  clock: Clock;
  unlocks: Pick<UnlockServiceImpl, "listDescribed" | "markerTarget">;
  store: Pick<SqliteUnlockStore, "pendingRequests" | "recentGrants" | "recentClosedRequests">;
  /** Id of the code request open at the gate (of any kind), or `null`. */
  pendingCodeId: () => string | null;
  inboxEnabled: () => boolean;
  defaultSessionMode: () => "readonly" | "approve-each" | "auto";
  /** `assistant.sessions.roots` of the approved configuration. */
  projectFolders?: () => readonly string[];
  /** Work folder of sessions created for work without a project (`assistant.sessions.workDir`). */
  workFolder?: () => string | null;
  /** Maintenance session resolved in the catalog (`null` = not configured or unknown). */
  maintenanceSession?: () => { id: string; name: string } | null;
}

export interface DaemonStateSource {
  /** The turn's `<daemon_state>` block. */
  block(): string;
}

export function createDaemonStateSource(deps: DaemonStateSourceDeps): DaemonStateSource {
  const nameOf = (kind: UnlockRecord["targetKind"], id: string): string =>
    sanitizeDisplayName(deps.unlocks.markerTarget({ kind, id }).name ?? "") || id.slice(0, 8);

  const describeTarget = (kind: UnlockRecord["targetKind"], id: string): string =>
    kind === "run_kind" && id === STANDING_SESSIONS_ID
      ? t("daemon.daemonStateSource.allSessions")
      : t("daemon.daemonStateSource.target", {
          kind:
            kind === "routine"
              ? t("daemon.daemonStateSource.routine")
              : t("daemon.daemonStateSource.session"),
          name: nameOf(kind, id),
        });

  const openRequestPurpose = (now: number): string | null => {
    const id = deps.pendingCodeId();
    if (id === null) return null;
    const unlock = deps.store.pendingRequests(now).find((r) => r.id === id);
    if (unlock)
      return t("daemon.daemonStateSource.openRequest.releasingBypass", {
        target: describeTarget(unlock.targetKind, unlock.targetId),
      });
    if (id.startsWith("daemon.restart:")) return t("daemon.daemonStateSource.openRequest.restartingDaemon");
    if (id.startsWith("gate.")) return t("daemon.daemonStateSource.openRequest.confirmingSettings");
    return t("daemon.daemonStateSource.openRequest.confirmation");
  };

  const grantsAt = (now: number): DaemonStateGrant[] =>
    deps.unlocks.listDescribed(now).map((row) => {
      if (row.role === "standing")
        return { label: "", kind: "all_sessions", expiresAt: row.record.expiresAt };
      if (row.role === "exclusion") {
        return {
          label: nameOf("session", row.excludedSessionId ?? ""),
          kind: "exclusion",
          expiresAt: row.record.expiresAt,
        };
      }
      return {
        label: nameOf(row.record.targetKind, row.record.targetId),
        kind: "session",
        expiresAt: row.record.expiresAt,
      };
    });

  const block = (): string => {
    const now = deps.clock.now();
    const grants = grantsAt(now);
    const since = now - RECENT_WINDOW_MS;
    const actions: DaemonStateAction[] = [];
    for (const g of deps.store.recentGrants(since)) {
      if (g.targetId.startsWith("sessions!")) continue;
      const what = describeTarget(g.targetKind, g.targetId);
      if (g.grantedAt >= since)
        actions.push({
          at: g.grantedAt,
          text: t("daemon.daemonStateSource.action.bypassGranted", { target: what }),
        });
      if (g.revokedAt !== null && g.revokedAt >= since)
        actions.push({
          at: g.revokedAt,
          text: t("daemon.daemonStateSource.action.bypassRemoved", { target: what }),
        });
    }
    for (const r of deps.store.recentClosedRequests(since)) {
      const what = describeTarget(r.targetKind, r.targetId);
      actions.push({
        at: r.decidedAt ?? r.requestedAt,
        text:
          r.state === "expired"
            ? t("daemon.daemonStateSource.action.codeRequestExpired", { target: what })
            : t("daemon.daemonStateSource.action.codeRequestCancelled", { target: what }),
      });
    }

    return buildDaemonStateBlock({
      now,
      grants,
      openCodeRequest: openRequestPurpose(now),
      inboxEnabled: deps.inboxEnabled(),
      defaultSessionMode: deps.defaultSessionMode(),
      recentActions: actions,
      projectFolders: deps.projectFolders?.() ?? [],
      workFolder: deps.workFolder?.() ?? null,
      maintenanceSession: deps.maintenanceSession?.() ?? null,
    });
  };

  return { block };
}
