/**
 * Human-gate dialog text, built only from structured data (never from caller prose). Values come from
 * configuration and from names that may contain untrusted text: they are stripped of control characters and
 * truncated.
 */
import type { GateAction } from "../../core/agent-ports.js";
import { isoLocal } from "../../core/text.js";
import type { ActorKind } from "../../core/types.js";

export const DIALOG_TITLE = "wa-agent-assistant: approve this action?";
const MAX_DETAIL_LINES = 14;
const MAX_VALUE_CHARS = 160;

/** Control character (C0, DEL, C1) or Unicode line/paragraph separator. */
export function isControlChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

/** Removes control characters (including line breaks) and limits the length. */
export function sanitizeDialogValue(value: string | number | boolean, maxChars = MAX_VALUE_CHARS): string {
  const clean = [...String(value)]
    .map((ch) => (isControlChar(ch) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

export function buildDialogBody(
  action: GateAction,
  details: Record<string, string | number | boolean>,
  claimedActor: ActorKind | "unknown",
  at: Date,
  timeZone: string | null,
): string {
  const entries = Object.entries(details);
  const shown = entries.slice(0, MAX_DETAIL_LINES);
  const lines = [
    `Action: ${action}`,
    `Claimed actor: ${claimedActor} (unverified)`,
    `Time: ${isoLocal(at.getTime(), timeZone)}`,
  ];
  if (shown.length > 0) {
    lines.push("Details:");
    for (const [key, value] of shown) {
      lines.push(`- ${sanitizeDialogValue(key)}: ${sanitizeDialogValue(value)}`);
    }
    if (entries.length > shown.length) lines.push(`- (+${entries.length - shown.length} more)`);
  }
  lines.push("", "If you did not just run a wa command, press Deny.");
  return lines.join("\n");
}
