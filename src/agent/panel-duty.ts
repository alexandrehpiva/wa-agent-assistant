/**
 * Measurement of the panel duty (ADR 0007): how many panel write or control tools a turn called. The list comes from
 * the contract table, so a tool added there is counted without touching this file. Reads do not count, and neither
 * does the outcome of the call: the duty is about trying to keep the panel current, and a refused call (locked target,
 * hourly limit) is still an attempt the owner can see in the panel's history.
 */
import { PANEL_TOOLS, PanelToolKind } from "@wa-agent/contracts";
import { shortToolName } from "./auto-retry.js";

const PANEL_WRITE_TOOLS: ReadonlySet<string> = new Set(
  PANEL_TOOLS.filter((tool) => tool.kind !== PanelToolKind.Read).map((tool) => tool.mcp),
);

/** Is this tool (as the model calls it, with or without the `mcp__<server>__` prefix) a panel write or control tool? */
export function isPanelWriteTool(name: string): boolean {
  return PANEL_WRITE_TOOLS.has(shortToolName(name));
}

/** Number of panel write or control calls among the calls of a turn. */
export function countPanelWriteCalls(calls: readonly { name: string }[]): number {
  return calls.reduce((total, call) => total + (isPanelWriteTool(call.name) ? 1 : 0), 0);
}
