/**
 * `wa doctor` line with the group assistant's model runs, read from the trace files (works with the daemon
 * stopped). Observability only: nothing is limited.
 */
import { join } from "node:path";
import { groupModelRunsCheck } from "../cli/doctor.js";
import { listTraces } from "../group-assistant/trace.js";

export function groupRunsDoctorChecks(stateDir: string, now: number = Date.now()) {
  return groupModelRunsCheck(listTraces(join(stateDir, "traces", "group"), now - 24 * 3_600_000), now);
}
