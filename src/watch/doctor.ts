/**
 * Watch checks in `wa doctor`, read-only: how many are active, last fired, consecutive failures, pause on
 * failure, overdue and stuck burst or digest (stalled engine), cursor lagging behind the message database, and
 * the hours of each. No message text and no phone numbers.
 */

import { formatLocal } from "../agent/daemon-state.js";
import type { DoctorCheck } from "../cli/doctor.js";
import type { SqlDatabase } from "../core/sql.js";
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
    return [{ name: "Watches", status: "ok", detail: "none yet (tables not created)" }];
  }
  if (!hasTable(db, "watch_schedule")) {
    return [
      {
        name: "Watches",
        status: "warn",
        detail: "tables are from version 1",
        fix: "Restart the daemon once: it upgrades the watch tables.",
      },
    ];
  }
  const store = new SqliteWatchStore(db, { readOnly: true });
  const jobs = store.listJobs();
  const active = jobs.filter((j) => j.state === "active");
  const paused = jobs.filter((j) => j.state === "paused");
  const checks: DoctorCheck[] = [
    {
      name: "Watches",
      status: "ok",
      detail: `${active.length} active, ${paused.length} paused`,
    },
  ];
  for (const job of paused) {
    if (job.pausedReason === "failures") {
      checks.push({
        name: `Watch "${safe(job.name)}"`,
        status: "warn",
        detail: "paused after consecutive failures",
        fix: `See \`wa watch fires "${job.name}"\` and \`wa agent runs\`; then \`wa watch resume "${job.name}"\`.`,
      });
    }
  }
  for (const job of active) {
    const last = store.lastFire(job.id);
    const lastText = last ? `last ${last.outcome} at ${formatLocal(last.decidedAt, now)}` : "never fired";
    const hours =
      job.trigger === "schedule"
        ? ""
        : `; ${inWindow(job.activeWindow, now) ? "inside" : "outside"} its hours`;
    const parts = [`${job.trigger}/${job.action}`, lastText, ruleText(job) + hours];
    let status: DoctorCheck["status"] = "ok";
    let fix: string | undefined;
    if (job.consecutiveFailures > 0) {
      status = "warn";
      parts.push(`${job.consecutiveFailures} failure(s) in a row`);
      fix = `See \`wa watch fires "${job.name}"\` and \`wa agent runs\`.`;
    }
    const stuck = store.openBursts(job.id).filter((b) => b.dueAt < now - STUCK_MS);
    if (stuck.length > 0 && input.daemonRunning) {
      status = "warn";
      parts.push(`${stuck.length} burst(s) overdue and not handled`);
      fix = "The watch engine may be stuck: check the daemon log and restart the daemon.";
    }
    const schedule = store.schedule(job.id);
    if (job.trigger === "schedule") {
      if (schedule?.nextAt) parts.push(`next summary at ${formatLocal(schedule.nextAt, now)}`);
      if (schedule?.nextAt && schedule.nextAt < now - STUCK_MS && input.daemonRunning) {
        status = "warn";
        parts.push("summary overdue");
        fix = "The watch engine may be stuck: check the daemon log and restart the daemon.";
      }
    }
    checks.push({
      name: `Watch "${safe(job.name)}"`,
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
        ? { name: "Watch cursor", status: "ok", detail: `up to date (seq ${cursor})` }
        : {
            name: "Watch cursor",
            status: "warn",
            detail: `${row.n} message(s) older than 10 min are past the cursor (seq ${cursor})`,
            fix: "The watch engine is not reading new messages: check the daemon log and restart the daemon.",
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
        ? "no batch received yet"
        : `last batch at ${formatLocal(info.lastBatchAt, now)}`,
      `${info.eventsSeen} event(s) seen`,
    ];
    let fix: string | undefined;
    if (info.notices.includes("login_expired")) {
      parts.push("login expired");
      fix = `Only you can sign in again: run \`teams login ${account} --reauth\`; the watch resumes by itself.`;
    }
    if (info.notices.includes("start_failed")) {
      parts.push("the reader could not start");
      fix ??= `Check that \`teams\` is installed and runs (\`teams status --account ${account}\`); if it is not on the daemon's PATH, set assistant.watch.teamsCommand to its absolute path.`;
    }
    if (info.notices.includes("contract_changed")) {
      parts.push("the reader speaks an unknown contract version");
      fix ??=
        "Update the Teams CLI (`teams`) and wa-agent-assistant to compatible versions, then restart the daemon.";
    }
    const silentSince = info.lastBatchAt ?? activeSince;
    if (daemonRunning && now - silentSince > TEAMS_SILENT_MS) {
      parts.push("no batch for more than 5 min");
      fix ??= "The Teams reader may be stuck: check the daemon log and restart the daemon.";
    }
    checks.push({
      name: `Teams source ${account}`,
      status: fix ? "warn" : "ok",
      detail: parts.join("; "),
      ...(fix ? { fix } : {}),
    });
  }
  return checks;
}
