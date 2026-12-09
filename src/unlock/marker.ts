/**
 * Visible marker and texts of the bypass unlocks.
 * Everything here is built by the daemon from structured data (target, catalog name, expiry): no model text
 * enters, so a hostile request cannot disguise what is being unlocked.
 * Owner-facing texts are written in a human tone: no TOTP, token, grant or OTP jargon.
 */
import { createHash } from "node:crypto";
import type { UnlockTargetKind } from "../core/agent-ports.js";

/** 4-character string from the same alphabet as the approval codes (no 0, 1, I, L, O). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const LOCK_EMOJI = "🔒";
const MAX_NAME_CHARS = 40;

/** Stable short code of the target (4 characters), the same every time the target appears. */
export function shortCodeFor(targetId: string): string {
  const digest = createHash("sha256").update(targetId).digest();
  let code = "";
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[(digest[i] ?? 0) % CODE_ALPHABET.length];
  return code;
}

/** A catalog name may contain third-party text: no control characters, no markup, length-limited. */
export function sanitizeDisplayName(name: string): string {
  const flat = [...name]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
      return control || ch === '"' || ch === "\u00ab" || ch === "\u00bb" ? " " : ch;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = [...flat];
  return clipped.length > MAX_NAME_CHARS ? `${clipped.slice(0, MAX_NAME_CHARS - 1).join("")}...` : flat;
}

export interface MarkerTarget {
  kind: UnlockTargetKind;
  id: string;
  /** Catalog name (session), routine name or kind name; when absent it falls back to the short id. */
  name?: string | null;
}

/** `🔒 <NAME> · <CODE>`. */
export function lockMarker(target: MarkerTarget): string {
  const name = sanitizeDisplayName(target.name ?? "") || target.id.slice(0, 8);
  return `${LOCK_EMOJI} ${name} · ${shortCodeFor(target.id)}`;
}

/** Prefixes the owner-facing text with the marker. The only formatter: the pipeline calls it, the model does not decide. */
export function markOwnerText(text: string, target: MarkerTarget): string {
  return `${lockMarker(target)}: ${text}`;
}

export const RUN_KIND_LABELS: Readonly<Record<string, string>> = {
  delegated: "all sessions I open or continue for you from now on",
  vault: "all vault sessions I open for you from now on",
  sessions: "all sessions I open or continue for you, until you remove it",
  routine: "all routines",
};

/** `run_kind` target of the standing unlock covering all sessions. */
export const STANDING_SESSIONS_ID = "sessions";
/** Id prefix of a per-session exclusion inside a standing unlock (`run_kind` `sessions!<uuid>`). */
export const SESSION_EXCLUSION_PREFIX = "sessions!";

/** Validity period in plain words. `null` = until the owner removes it. */
export function describeExpiry(expiresInSec: number | null): string {
  if (expiresInSec === null) return "with no expiry";
  const minutes = Math.round(expiresInSec / 60);
  if (minutes < 60) return `for ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `for ${hours} ${hours === 1 ? "hour" : "hours"}`;
  const days = Math.round(hours / 24);
  return `for ${days} days`;
}

/** What is being unlocked, with the right prepositions (`on`, `of`) to fit into sentences. */
export interface UnlockedThing {
  /** No preposition: `session "x" (K7Q2)`. */
  plain: string;
  /** `on session "x" (K7Q2)`. */
  on: string;
  /** `of session "x" (K7Q2)`. */
  of: string;
}

export function describeUnlockedThing(target: MarkerTarget): UnlockedThing {
  const label = sanitizeDisplayName(target.name ?? "") || target.id.slice(0, 8);
  const code = shortCodeFor(target.id);
  if (target.kind === "run_kind") {
    const all = RUN_KIND_LABELS[target.id] ?? `all runs of kind ${label}`;
    return { plain: all, on: `on ${all}`, of: `of ${all}` };
  }
  const noun = target.kind === "routine" ? "routine" : "session";
  const rest = `${noun} "${label}" (${code})`;
  return { plain: rest, on: `on ${rest}`, of: `of ${rest}` };
}

/** Lines of the human-gate dialog, built by the daemon. */
export function buildGrantDialogDetails(
  target: MarkerTarget,
  expiresInSec: number | null,
): Record<string, string> {
  return {
    unlock: "run WITHOUT any permission check (--dangerously-skip-permissions)",
    "target kind": target.kind,
    target: sanitizeDisplayName(target.name ?? "") || target.id,
    "target id": target.id,
    "short code": shortCodeFor(target.id),
    expires: expiresInSec === null ? "never (until revoked)" : `in ${Math.round(expiresInSec / 60)} min`,
    inherited: "no (not by forks, sub-delegations or notify-woken runs)",
  };
}

/**
 * Pool of unlock-request phrasings (used in the chat); chosen by the request id, so it is stable.
 * The owner's request is already the decision: every phrasing asks for the code directly, naming the target and
 * the expiry, and none asks whether they really want to unlock; the reply is just the code.
 */
const REQUEST_PHRASES: readonly ((t: UnlockedThing, when: string) => string)[] = [
  (t, w) => `To unlock bypass ${t.on}, ${w}, send me the 6-digit code from your authenticator app.`,
  (t, w) => `To turn on bypass ${t.on}, ${w}, just send me the 6-digit code from the authenticator app.`,
  (t, w) =>
    `I'll remove the permission prompts (bypass) ${t.of}, ${w}. Send me the 6-digit code from the authenticator app.`,
  (t, w) =>
    `Unlocking bypass ${t.on}, ${w}. All I need is the 6-digit code your authenticator app is showing.`,
  (t, w) =>
    `To let ${t.plain} run without asking anything (bypass), ${w}, send me the 6-digit code from the authenticator app.`,
];

export const REQUEST_PHRASE_COUNT = REQUEST_PHRASES.length;

/** Text of the unlock request: names the target and what is unlocked; the phrasing is picked from the request id. */
export function buildGrantRequestText(
  target: MarkerTarget,
  expiresInSec: number | null,
  requestId: string,
): string {
  const index = createHash("sha256").update(requestId).digest().readUInt32BE(0) % REQUEST_PHRASES.length;
  const phrase = REQUEST_PHRASES[index] as (typeof REQUEST_PHRASES)[number];
  return phrase(describeUnlockedThing(target), describeExpiry(expiresInSec));
}

/** Confirmation after unlocking, already with the marker. */
export function buildGrantedText(target: MarkerTarget, expiresInSec: number | null): string {
  return markOwnerText(
    `bypass unlocked ${describeExpiry(expiresInSec)}. To remove it, just ask me to remove the bypass here.`,
    target,
  );
}

/** Revocation confirmation (silent tightening: no question, with the marker for a known target). */
export function buildRevokedText(target: MarkerTarget): string {
  return markOwnerText("bypass removed. From the next run on, it asks for permission again.", target);
}
