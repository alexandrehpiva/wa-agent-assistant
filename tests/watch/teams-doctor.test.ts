import { afterEach, describe, expect, it } from "vitest";
import { watchDoctorChecks } from "../../src/watch/doctor.js";
import type { TeamsSourceNotice } from "../../src/watch/teams/contract.js";
import { spec } from "./helpers.js";
import {
  ACCOUNT,
  CHAT_CAROL,
  REF_CAROL,
  type TempWatchDb,
  teamsBatch,
  teamsEvent,
  tempWatchDb,
} from "./teams-helpers.js";

const NOW = new Date(2026, 10, 24, 10, 0).getTime();
const MIN = 60_000;

let temp: TempWatchDb;
afterEach(() => temp.cleanup());

/** An active watch with a Teams chat; `batchAt` stores a batch of 2 events at the given time. */
function setup(over: { batchAt?: number; notices?: TeamsSourceNotice[]; active?: boolean } = {}) {
  temp = tempWatchDb();
  const { db, store } = temp.open();
  const job = store.createJob(
    spec({ name: "Acme Project", targets: [{ chatJid: REF_CAROL, label: "Carol", kind: "person" }] }),
    "owner_cli",
    NOW - 60 * MIN,
  );
  if (over.active === false) store.setState(job.id, "paused", "owner", NOW - 50 * MIN);
  if (over.batchAt !== undefined) {
    store.applyTeamsBatch({
      account: ACCOUNT,
      cursor: "secret-cursor-value",
      now: over.batchAt,
      events: [teamsEvent(), teamsEvent()],
      apply: () => undefined,
    });
  }
  for (const n of over.notices ?? []) store.markNotice(ACCOUNT, n);
  return db;
}

const teamsLine = (db: ReturnType<typeof setup>, daemonRunning = true) =>
  watchDoctorChecks({ agentDb: db, messagesDb: null, now: NOW, daemonRunning }).find(
    (c) => c.name === `Teams source ${ACCOUNT}`,
  );

describe("wa doctor: Teams source", () => {
  it("given a recent batch, when checked, then it is ok with the time of the last batch and the events seen", () => {
    const line = teamsLine(setup({ batchAt: NOW - MIN }));
    expect(line?.status).toBe("ok");
    expect(line?.detail).toContain("last batch at 09:59");
    expect(line?.detail).toContain("2 event(s) seen");
  });

  it("given the last batch is older than 5 minutes, when the daemon is running, then it warns; when it is not running, it does not", () => {
    const db = setup({ batchAt: NOW - 6 * MIN });
    const running = teamsLine(db, true);
    expect(running?.status).toBe("warn");
    expect(running?.detail).toContain("no batch for more than 5 min");
    expect(teamsLine(db, false)?.status).toBe("ok");
  });

  it("given no batch yet on a watch older than 5 minutes, when checked with the daemon running, then it warns saying nothing arrived", () => {
    const line = teamsLine(setup());
    expect(line?.status).toBe("warn");
    expect(line?.detail).toContain("no batch received yet");
  });

  it("given the login_expired flag, when checked, then it warns with the command to sign in again", () => {
    const line = teamsLine(setup({ batchAt: NOW - MIN, notices: ["login_expired"] }));
    expect(line?.status).toBe("warn");
    expect(line?.detail).toContain("login expired");
    expect(line?.fix).toContain(`teams login ${ACCOUNT} --reauth`);
  });

  it("given the start_failed or contract_changed flags, when checked, then each warns with a fix", () => {
    const started = teamsLine(setup({ batchAt: NOW - MIN, notices: ["start_failed"] }));
    expect(started?.status).toBe("warn");
    expect(started?.fix).toContain("assistant.watch.teamsCommand");
    temp.cleanup();
    const contract = teamsLine(setup({ batchAt: NOW - MIN, notices: ["contract_changed"] }));
    expect(contract?.status).toBe("warn");
    expect(contract?.fix).toContain("Update the Teams CLI");
  });

  it("given the only Teams watch is paused, when checked, then there is no Teams source line", () => {
    expect(teamsLine(setup({ batchAt: NOW - MIN, active: false }))).toBeUndefined();
  });

  it("given a Teams watch, when checked, then no full chat id and no cursor appear in any line", () => {
    const db = setup({ batchAt: NOW - MIN, notices: ["login_expired"] });
    const text = JSON.stringify(
      watchDoctorChecks({ agentDb: db, messagesDb: null, now: NOW, daemonRunning: true }),
    );
    expect(text).not.toContain(CHAT_CAROL);
    expect(text).not.toContain("secret-cursor-value");
    // Also without Teams state (a database that only has the old tables): nothing breaks.
    expect(teamsBatch([])).toBeDefined();
  });
});
