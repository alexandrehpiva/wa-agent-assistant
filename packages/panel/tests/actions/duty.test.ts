/**
 * The weekly duty measurement (assistant ADR 0007, spec section 9): turns from the assistant, corrections from the
 * panel, the rate between them, and the degraded answer when the assistant is silent.
 */
import { describe, expect, it } from "vitest";
import { TURN_MATCH_TOLERANCE_MS, weekStartOf } from "../../src/actions/duty.js";
import { createActions } from "../../src/actions/index.js";
import { createChangeBus } from "../../src/contracts/bus.js";
import type { OrganizeStore } from "../../src/contracts/organize.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";
import { FakeDaemon } from "../helpers/server-fake-daemon.js";

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
/** Thursday 2026-12-10 12:00 UTC; its week starts Monday 2026-12-07 00:00 UTC. */
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const THIS_WEEK = Date.UTC(2026, 11, 7);

function build() {
  const repos = createMemoryRepos();
  const daemon = new FakeDaemon();
  const actions = createActions({
    repos,
    // The duty report never writes to the organization: any use of the store is a test failure.
    organize: new Proxy({} as OrganizeStore, {
      get: (_target, name) => {
        throw new Error(`the duty report must not use organize.${String(name)}`);
      },
    }),
    daemon,
    bus: createChangeBus(),
    language: "pt-BR",
    version: "0.0.0-test",
    now: () => NOW,
  });
  return { repos, daemon, actions };
}

const turn = (turnId: string, at: number, panelWriteCalls: number, channel = "phone") => ({
  turnId,
  at,
  channel,
  panelWriteCalls,
});

describe("duty weeks", () => {
  it("Given any moment, When its week start is computed, Then it is the Monday at 00:00 UTC", () => {
    expect(weekStartOf(NOW)).toBe(THIS_WEEK);
    expect(weekStartOf(THIS_WEEK)).toBe(THIS_WEEK);
    expect(weekStartOf(THIS_WEEK - 1)).toBe(THIS_WEEK - WEEK);
    expect(weekStartOf(Date.UTC(2026, 11, 13, 23, 59, 59))).toBe(THIS_WEEK);
  });

  it("Given no weeks asked, When the report is read, Then it has four weeks, newest first, each a Monday", async () => {
    const { actions } = build();

    const { weeks } = await actions.duty();

    expect(weeks.map((w) => w.weekStart)).toEqual([
      THIS_WEEK,
      THIS_WEEK - WEEK,
      THIS_WEEK - 2 * WEEK,
      THIS_WEEK - 3 * WEEK,
    ]);
  });
});

describe("duty report", () => {
  it("Given a week of turns and corrections, When the report is read, Then it counts the turns with a panel write, the changes, the corrections and the rate", async () => {
    const { repos, daemon, actions } = build();
    const monday = THIS_WEEK + 3_600_000;
    daemon.turnStats = [
      turn("t1", monday, 2), // wrote to the panel
      turn("t2", monday + 600_000, 0), // wrote nothing, and the classifier corrected it
      turn("t3", monday + 1_200_000, 1), // wrote to the panel and the classifier still corrected it
      turn("t4", monday + 1_800_000, 0), // nothing happened
      turn("t5", THIS_WEEK - 1000, 3), // last week
    ];
    await repos.corrections.record(
      [
        {
          kind: "pending_resolved",
          subjectId: "sub-1",
          turnWindow: { from: monday + 590_000, to: monday + 610_000 },
        },
        {
          kind: "status_changed",
          subjectId: "sub-1",
          turnWindow: { from: monday + 590_000, to: monday + 610_000 },
        },
        {
          kind: "pending_opened",
          subjectId: "sub-2",
          turnWindow: { from: monday + 1_190_000, to: monday + 1_210_000 },
        },
      ],
      monday + 700_000,
    );

    const { weeks } = await actions.duty(2);

    expect(weeks[0]).toEqual({
      weekStart: THIS_WEEK,
      turns: 4,
      turnsWithPanelWrite: 2,
      turnsWithChange: 3, // t1 (write), t2 (correction), t3 (both)
      classifierCorrections: 3,
      correctionRate: 2 / 3, // t2 and t3 have a correction
    });
    expect(weeks[1]).toEqual({
      weekStart: THIS_WEEK - WEEK,
      turns: 1,
      turnsWithPanelWrite: 1,
      turnsWithChange: 1,
      classifierCorrections: 0,
      correctionRate: 0,
    });
  });

  it("Given a week with turns that changed nothing, When the report is read, Then the rate is null", async () => {
    const { daemon, actions } = build();
    daemon.turnStats = [turn("t1", THIS_WEEK + 1000, 0), turn("t2", THIS_WEEK + 2000, 0)];

    const { weeks } = await actions.duty(1);

    expect(weeks[0]).toMatchObject({ turns: 2, turnsWithChange: 0, correctionRate: null });
  });

  it("Given a turn that ended a little outside the window of a batch, When the report is read, Then the tolerance still matches it and a far turn does not", async () => {
    const { repos, daemon, actions } = build();
    const at = THIS_WEEK + 5 * 3_600_000;
    daemon.turnStats = [turn("near", at + TURN_MATCH_TOLERANCE_MS - 1, 0), turn("far", at + 60_000, 0)];
    await repos.corrections.record(
      [{ kind: "status_changed", subjectId: "sub-1", turnWindow: { from: at - 3000, to: at } }],
      at + 10_000,
    );

    const { weeks } = await actions.duty(1);

    expect(weeks[0]).toMatchObject({
      turns: 2,
      turnsWithChange: 1,
      classifierCorrections: 1,
      correctionRate: 1,
    });
  });

  it("Given the assistant does not answer, When the report is read, Then the weeks come with the corrections and zero turns, without an error", async () => {
    const { repos, daemon, actions } = build();
    daemon.statsFail = true;
    await repos.corrections.record(
      [
        {
          kind: "pending_resolved",
          subjectId: "sub-1",
          turnWindow: { from: THIS_WEEK + 1000, to: THIS_WEEK + 2000 },
        },
      ],
      THIS_WEEK + 3000,
    );

    const { weeks } = await actions.duty(1);

    expect(weeks).toEqual([
      {
        weekStart: THIS_WEEK,
        turns: 0,
        turnsWithPanelWrite: 0,
        turnsWithChange: 0,
        classifierCorrections: 1,
        correctionRate: null,
      },
    ]);
  });

  it("Given a request for four weeks, When the assistant is asked, Then it is asked once for the whole interval", async () => {
    const { daemon, actions } = build();

    await actions.duty(4);

    expect(daemon.statsCalls).toEqual([{ since: THIS_WEEK - 3 * WEEK, until: THIS_WEEK + WEEK }]);
  });
});
