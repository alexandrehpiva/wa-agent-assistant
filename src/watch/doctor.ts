/**
 * Watch checks in `wa doctor`, read-only: how many are active, last fired, consecutive failures, pause on
 * failure, overdue and stuck burst or digest (stalled engine), cursor lagging behind the message database, and
 * the hours of each. No message text and no phone numbers.
 */

import { formatLocal } from "../agent/daemon-state.js";
import type { DoctorCheck } from "../cli/doctor.js";
import type { SqlDatabase } from "../core/sql.js";
import { t } from "../i18n/index.js";
import { SqliteWatchStore } from "./store.js";
import { parseTeamsChatRef } from "./teams/contract.js";
import { ruleText, safe } from "./text.js";
import type { WatchJob } from "./types.js";
import { inWindow } from "./window.js";

/** Overdue for longer than this and still open: the engine is not moving. */
const STUCK_MS = 5 * 60_000;
/** Teams source with no batch for longer than this while the daemon is running: the reader is not moving. */
const TEAMS_SILENT_MS = 5 * 60_000;
/** Messages older than this past the cursor: the scan fell behind. */
const CURSOR_LAG_MS = 10 * 60_000;

export interface WatchDoctorInput {
  /** `agent.sqlite` opened read-only, or `null` when it does not exist yet. */
  agentDb: SqlDatabase | null;
  /** `db.sqlite` (messages) read-only, for the cursor lag; `null` skips that check. */
  messagesDb: SqlDatabase | null;
  now: number;
  daemonRunning: boolean;
}

function hasTable(db: SqlDatabase, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

export function watchDoctorChecks(input: WatchDoctorInput): DoctorCheck[] {
  const { agentDb: db, now } = input;
  if (!db || !hasTable(db, "watch_jobs")) {
    return [{ name: t("watch.doctor.name"), status: "ok", detail: t("watch.doctor.noneYet") }];
  }
  if (!hasTable(db, "watch_schedule")) {
    return [
      {
        name: t("watch.doctor.name"),
        status: "warn",
        detail: t("watch.doctor.tablesV1"),
        fix: t("watch.doctor.restartUpgrade"),
      },
    ];
  }
  const store = new SqliteWatchStore(db, { readOnly: true });
  const jobs = store.listJobs();
  const active = jobs.filter((j) => j.state === "active");
  const paused = jobs.filter((j) => j.state === "paused");
  const checks: DoctorCheck[] = [
    {
      name: t("watch.doctor.name"),
      status: "ok",
      detail: t("watch.doctor.counts", { active: active.length, paused: paused.length }),
    },
  ];
  for (const job of paused) {
    if (job.pausedReason === "failures") {
      checks.push({
        name: t("watch.doctor.watchName", { name: safe(job.name) }),
        status: "warn",
        detail: t("watch.doctor.pausedFailures"),
        fix: t("watch.doctor.fixResume", { name: job.name }),
      });
    }
  }
  for (const job of active) {
    const last = store.lastFire(job.id);
    const lastText = last
      ? t("watch.doctor.lastFired", { outcome: last.outcome, time: formatLocal(last.decidedAt, now) })
      : t("watch.doctor.neverFired");
    const hours =
      job.trigger === "schedule"
        ? ""
        : inWindow(job.activeWindow, now)
          ? t("watch.doctor.insideHours")
          : t("watch.doctor.outsideHours");
    const parts = [`${job.trigger}/${job.action}`, lastText, ruleText(job) + hours];
    let status: DoctorCheck["status"] = "ok";
    let fix: string | undefined;
    if (job.consecutiveFailures > 0) {
      status = "warn";
      parts.push(t("watch.doctor.failuresInRow", { count: job.consecutiveFailures }));
      fix = t("watch.doctor.seeFires", { name: job.name });
    }
    const stuck = store.openBursts(job.id).filter((b) => b.dueAt < now - STUCK_MS);
    if (stuck.length > 0 && input.daemonRunning) {
      status = "warn";
      parts.push(t("watch.doctor.stuckBursts", { count: stuck.length }));
      fix = t("watch.doctor.mayBeStuck");
    }
    const schedule = store.schedule(job.id);
    if (job.trigger === "schedule") {
      if (schedule?.nextAt)
        parts.push(t("watch.doctor.nextSummary", { time: formatLocal(schedule.nextAt, now) }));
      if (schedule?.nextAt && schedule.nextAt < now - STUCK_MS && input.daemonRunning) {
        status = "warn";
        parts.push(t("watch.doctor.summaryOverdue"));
        fix = t("watch.doctor.mayBeStuck");
      }
    }
    checks.push({
      name: t("watch.doctor.watchName", { name: safe(job.name) }),
      status,
      detail: parts.join("; "),
      ...(fix ? { fix } : {}),
    });
  }
  if (
    active.length > 0 &&
    input.messagesDb &&
    input.daemonRunning &&
    hasTable(input.messagesDb, "messages")
  ) {
    const cursor = store.cursor();
    const row = input.messagesDb
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE seq > ? AND timestamp < ?")
      .get(cursor, now - CURSOR_LAG_MS) as { n: number };
    checks.push(
      Number(row.n) === 0
        ? {
            name: t("watch.doctor.cursorName"),
            status: "ok",
            detail: t("watch.doctor.cursorUpToDate", { seq: cursor }),
          }
        : {
            name: t("watch.doctor.cursorName"),
            status: "warn",
            detail: t("watch.doctor.cursorLag", { count: Number(row.n), seq: cursor }),
            fix: t("watch.doctor.cursorHint"),
          },
    );
  }
  checks.push(...teamsSourceChecks(store, db, active, now, input.daemonRunning));
  return checks;
}

/**
 * One line per Teams account with an active watch: when the last batch arrived, how many events the account has
 * brought and what the reader reported (login expired, start failed, new contract). Only time, count and account
 * name: no message text and no chat id.
 */
function teamsSourceChecks(
  store: SqliteWatchStore,
  db: SqlDatabase,
  active: readonly WatchJob[],
  now: number,
  daemonRunning: boolean,
): DoctorCheck[] {
  if (!hasTable(db, "watch_source_state")) return [];
  const since = new Map<string, number>();
  for (const job of active) {
    for (const target of store.targets(job.id)) {
      const ref = parseTeamsChatRef(target.chatJid);
      if (ref) since.set(ref.account, Math.min(since.get(ref.account) ?? job.createdAt, job.createdAt));
    }
  }
  const checks: DoctorCheck[] = [];
  for (const [account, activeSince] of [...since].sort(([a], [b]) => a.localeCompare(b))) {
    const info = store.teamsSourceInfo(account);
    const parts = [
      info.lastBatchAt === null
        ? t("watch.doctor.noBatchYet")
        : t("watch.doctor.lastBatch", { time: formatLocal(info.lastBatchAt, now) }),
      t("watch.doctor.eventsSeen", { count: info.eventsSeen }),
    ];
    let fix: string | undefined;
    if (info.notices.includes("login_expired")) {
      parts.push(t("watch.doctor.loginExpired"));
      fix = t("watch.doctor.loginFix", { account });
    }
    if (info.notices.includes("start_failed")) {
      parts.push(t("watch.doctor.startFailed"));
      fix ??= t("watch.doctor.startFailedFix", { account });
    }
    if (info.notices.includes("contract_changed")) {
      parts.push(t("watch.doctor.contractChanged"));
      fix ??= t("watch.doctor.contractFix");
    }
    const silentSince = info.lastBatchAt ?? activeSince;
    if (daemonRunning && now - silentSince > TEAMS_SILENT_MS) {
      parts.push(t("watch.doctor.silentBatch"));
      fix ??= t("watch.doctor.readerMayBeStuck");
    }
    checks.push({
      name: t("watch.doctor.teamsSourceName", { account }),
      status: fix ? "warn" : "ok",
      detail: parts.join("; "),
      ...(fix ? { fix } : {}),
    });
  }
  return checks;
}
