/**
 * Duty measurement (assistant ADR 0007, spec section 9): per week, how many turns the assistant had, how many of them
 * wrote to the panel, how many changed something, and how many corrections the classifier had to make that the turn
 * could have done. The turns come from the assistant (no text); the corrections are the panel's own. With the assistant
 * silent or too old to know the route, the weeks still carry the corrections and zero turns: the screen says so.
 *
 * A turn "changed something" when it called a panel write or control tool or has a classifier correction. A correction
 * belongs to a turn when the moment the turn ended falls inside the correction's batch window, widened by a few seconds
 * (the chat timestamps have a one second resolution). The rate is turns with a correction over turns that changed
 * something, `null` when none did. The target is below 10% and it is indicative: nothing here blocks anything.
 */
import { type ClassifierCorrection, DUTY_WEEKS, type DutyWeek } from "@wa-agent/contracts";
import type { AssistantTurnStat } from "../contracts/ports.js";
import type { ActionContext } from "./context.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** How far a turn may sit outside the window of a batch and still belong to it. */
export const TURN_MATCH_TOLERANCE_MS = 5_000;

/** Start (Monday 00:00 UTC) of the week that holds `at`. */
export function weekStartOf(at: number): number {
  const date = new Date(at);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday);
}

function hasCorrection(turn: AssistantTurnStat, corrections: readonly ClassifierCorrection[]): boolean {
  return corrections.some(
    (correction) =>
      turn.at >= correction.turnWindow.from - TURN_MATCH_TOLERANCE_MS &&
      turn.at <= correction.turnWindow.to + TURN_MATCH_TOLERANCE_MS,
  );
}

function inWeek(at: number, start: number): boolean {
  return at >= start && at < start + WEEK_MS;
}

/** The weeks of the measurement, newest first. `weeks` counts the current week. */
export async function dutyReport(
  context: ActionContext,
  weeks: number = DUTY_WEEKS.default,
): Promise<{ weeks: DutyWeek[] }> {
  const now = context.now();
  const currentStart = weekStartOf(now);
  const oldestStart = currentStart - (weeks - 1) * WEEK_MS;
  const until = currentStart + WEEK_MS;

  const turns: AssistantTurnStat[] = await context.daemon
    .agentTurnStats({ since: oldestStart, until })
    .catch((): AssistantTurnStat[] => []);
  const corrections = await context.repos.corrections.list({
    since: oldestStart - TURN_MATCH_TOLERANCE_MS,
    until: until + TURN_MATCH_TOLERANCE_MS,
  });

  const report: DutyWeek[] = [];
  for (let index = 0; index < weeks; index += 1) {
    const weekStart = currentStart - index * WEEK_MS;
    const weekTurns = turns.filter((turn) => inWeek(turn.at, weekStart));
    const weekCorrections = corrections.filter((correction) => inWeek(correction.turnWindow.to, weekStart));
    const withPanelWrite = weekTurns.filter((turn) => turn.panelWriteCalls > 0).length;
    const withCorrection = weekTurns.filter((turn) => hasCorrection(turn, corrections)).length;
    const withChange = weekTurns.filter(
      (turn) => turn.panelWriteCalls > 0 || hasCorrection(turn, corrections),
    ).length;
    report.push({
      weekStart,
      turns: weekTurns.length,
      turnsWithPanelWrite: withPanelWrite,
      turnsWithChange: withChange,
      classifierCorrections: weekCorrections.length,
      correctionRate: withChange === 0 ? null : withCorrection / withChange,
    });
  }
  return { weeks: report };
}
