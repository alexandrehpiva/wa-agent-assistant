/**
 * `wa doctor`: opens `agent.sqlite` and the message database READ-ONLY and runs the watch checks. A missing or
 * locked database becomes a warning, never a doctor error.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DoctorCheck } from "../cli/doctor.js";
import { DbPurpose } from "../core/db-key.js";
import type { SqlDatabase } from "../core/sql.js";
import { t } from "../i18n/index.js";
import { openDatabase } from "../store/db-driver.js";
import { watchDoctorChecks } from "../watch/doctor.js";

function openReadOnly(path: string, purpose: DbPurpose): SqlDatabase | null {
  if (!existsSync(path)) return null;
  const db = openDatabase(path, { purpose, readOnly: true });
  db.exec("PRAGMA busy_timeout = 2000");
  return db;
}

export function runWatchDoctor(input: {
  stateDir: string;
  messagesDbPath: string;
  daemonRunning: boolean;
  now?: number;
}): DoctorCheck[] {
  let agentDb: SqlDatabase | null = null;
  let messagesDb: SqlDatabase | null = null;
  try {
    agentDb = openReadOnly(join(input.stateDir, "agent.sqlite"), DbPurpose.Agent);
    messagesDb = openReadOnly(input.messagesDbPath, DbPurpose.Messages);
    return watchDoctorChecks({
      agentDb,
      messagesDb,
      now: input.now ?? Date.now(),
      daemonRunning: input.daemonRunning,
    });
  } catch (error) {
    return [
      {
        name: t("daemon.watchDoctor.name"),
        status: "warn",
        detail: t("daemon.watchDoctor.couldNotRead", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      },
    ];
  } finally {
    agentDb?.close();
    messagesDb?.close();
  }
}
