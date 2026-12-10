/**
 * Visible marker and texts of the bypass unlocks.
 * Everything here is built by the daemon from structured data (target, catalog name, expiry): no model text
 * enters, so a hostile request cannot disguise what is being unlocked.
 * Owner-facing texts are written in a human tone: no TOTP, token, grant or OTP jargon.
 */
import { createHash } from "node:crypto";
import type { UnlockTargetKind } from "../core/agent-ports.js";
import { t, tn } from "../i18n/index.js";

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
      return control || ch === '"' || ch === "«" || ch === "»" ? " " : ch;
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

/** Label of a run kind the owner can read; `null` for a kind without a label. */
function runKindLabel(id: string): string | null {
  switch (id) {
    case "delegated":
      return t("unlockSecrets.marker.runKind.delegated");
    case "vault":
      return t("unlockSecrets.marker.runKind.vault");
    case "sessions":
      return t("unlockSecrets.marker.runKind.sessions");
    case "routine":
      return t("unlockSecrets.marker.runKind.routine");
    default:
      return null;
  }
}

/** `run_kind` target of the standing unlock covering all sessions. */
export const STANDING_SESSIONS_ID = "sessions";
/** Id prefix of a per-session exclusion inside a standing unlock (`run_kind` `sessions!<uuid>`). */
export const SESSION_EXCLUSION_PREFIX = "sessions!";

/** Validity period in plain words. `null` = until the owner removes it. */
export function describeExpiry(expiresInSec: number | null): string {
  if (expiresInSec === null) return t("unlockSecrets.marker.expiry.none");
  const minutes = Math.round(expiresInSec / 60);
  if (minutes < 60) return tn("unlockSecrets.marker.expiry.minutes", minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 48) return tn("unlockSecrets.marker.expiry.hours", hours);
  const days = Math.round(hours / 24);
  return t("unlockSecrets.marker.expiry.days", { count: days });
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
    const all = runKindLabel(target.id) ?? t("unlockSecrets.marker.runKind.unknownKind", { label });
    return {
      plain: all,
      on: t("unlockSecrets.marker.onTarget", { target: all }),
      of: t("unlockSecrets.marker.ofTarget", { target: all }),
    };
  }
  if (target.kind === "routine") {
    return {
      plain: t("unlockSecrets.marker.routine.plain", { name: label, code }),
      on: t("unlockSecrets.marker.routine.on", { name: label, code }),
      of: t("unlockSecrets.marker.routine.of", { name: label, code }),
    };
  }
  return {
    plain: t("unlockSecrets.marker.session.plain", { name: label, code }),
    on: t("unlockSecrets.marker.session.on", { name: label, code }),
    of: t("unlockSecrets.marker.session.of", { name: label, code }),
  };
}

/**
 * Lines of the human-gate dialog, built by the daemon. The keys are the dialog's field names and stay in English;
 * the values are the owner's language.
 */
export function buildGrantDialogDetails(
  target: MarkerTarget,
  expiresInSec: number | null,
): Record<string, string> {
  return {
    unlock: t("unlockSecrets.marker.dialog.unlockValue"),
    "target kind": target.kind,
    target: sanitizeDisplayName(target.name ?? "") || target.id,
    "target id": target.id,
    "short code": shortCodeFor(target.id),
    expires:
      expiresInSec === null
        ? t("unlockSecrets.marker.dialog.expiresNever")
        : t("unlockSecrets.marker.dialog.expiresIn", { minutes: Math.round(expiresInSec / 60) }),
    inherited: t("unlockSecrets.marker.dialog.inheritedValue"),
  };
}

/**
 * Pool of unlock-request phrasings (used in the chat); chosen by the request id, so it is stable.
 * The owner's request is already the decision: every phrasing asks for the code directly, naming the target and
 * the expiry, and none asks whether they really want to unlock; the reply is just the code.
 */
const REQUEST_PHRASES: readonly ((thing: UnlockedThing, when: string) => string)[] = [
  (thing, when) => t("unlockSecrets.marker.request.variant1", { on: thing.on, when }),
  (thing, when) => t("unlockSecrets.marker.request.variant2", { on: thing.on, when }),
  (thing, when) => t("unlockSecrets.marker.request.variant3", { of: thing.of, when }),
  (thing, when) => t("unlockSecrets.marker.request.variant4", { on: thing.on, when }),
  (thing, when) => t("unlockSecrets.marker.request.variant5", { plain: thing.plain, when }),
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
    t("unlockSecrets.marker.grantedText", { expiry: describeExpiry(expiresInSec) }),
    target,
  );
}

/** Revocation confirmation (silent tightening: no question, with the marker for a known target). */
export function buildRevokedText(target: MarkerTarget): string {
  return markOwnerText(t("unlockSecrets.marker.revokedText"), target);
}
