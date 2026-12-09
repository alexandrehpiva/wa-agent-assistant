/**
 * Resend of a rejected note: `wa inbox resend <note>` in the terminal (human gate) or the card number in the owner's own
 * chat. It rewrites it as a NEW envelope, signed again (v3), with the same body, the same origin and the same context
 * blocks (with their taint marks), plus the resend mark and the time of the original.
 *
 * It only resends what the daemon signed: the rejected file must be safe and the signature must check out
 * (`readVerifiedEnvelope`). That way a file planted in `rejected/` never gets a new signature. The destination is the
 * session SIGNED in the envelope, not the folder it was in. Each rejected note is resent once (`.resent` marker).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxEnvelope } from "./envelope.js";
import { RESENT_MARKER_SUFFIX, type RejectedNote } from "./rejected.js";
import type { InboxSpoolWriter, SpoolRefusal } from "./spool-writer.js";

export type ResendRefusal = "not_found" | "ambiguous" | "not_verifiable" | "already_resent" | SpoolRefusal;

export type ResendResult =
  | {
      ok: true;
      /** Id of the new envelope. */
      id: string;
      sessionId: string;
      original: { id: string; createdAt: number };
      origin: InboxEnvelope["origin"];
    }
  | { ok: false; reason: ResendRefusal };

/** Minimum id prefix accepted on the command line. */
export const RESEND_MIN_PREFIX = 8;

/** Finds the rejected note by the full id or by a unique prefix of at least 8 characters. */
export function findRejected(
  notes: readonly RejectedNote[],
  ref: string,
): { status: "found"; note: RejectedNote } | { status: "not_found" | "ambiguous" } {
  const wanted = ref.trim().toLowerCase();
  if (wanted.length === 0) return { status: "not_found" };
  const exact = notes.filter((n) => n.id.toLowerCase() === wanted);
  const matches =
    exact.length > 0
      ? exact
      : wanted.length >= RESEND_MIN_PREFIX
        ? notes.filter((n) => n.id.toLowerCase().startsWith(wanted))
        : [];
  if (matches.length === 0) return { status: "not_found" };
  if (matches.length > 1) return { status: "ambiguous" };
  return { status: "found", note: matches[0] as RejectedNote };
}

export interface ResendInput {
  root: string;
  writer: InboxSpoolWriter;
  note: RejectedNote;
  /** Owner proof (`buildOwnerOriginProof` of the digit in the own chat, or `buildOwnerTerminalProof`). */
  ownerOrigin: unknown;
  now: number;
}

export function resendRejected(input: ResendInput): ResendResult {
  const { note } = input;
  const env = note.envelope;
  if (!env) return { ok: false, reason: "not_verifiable" };
  if (note.resent) return { ok: false, reason: "already_resent" };
  const original = env.resentFrom ?? { id: env.id, createdAt: env.createdAt };
  const written = input.writer.write({
    sessionId: env.sessionId,
    origin: env.origin,
    body: env.body,
    ownerOrigin: input.ownerOrigin,
    contexts: env.contexts ?? [],
    resentFrom: original,
  });
  if (!written.ok) return written;
  try {
    writeFileSync(
      join(input.root, note.folder, "rejected", `${note.name}${RESENT_MARKER_SUFFIX}`),
      JSON.stringify({ v: 1, newId: written.id, at: input.now }),
      { mode: 0o600, flag: "wx" },
    );
  } catch {
    // Without the marker the notice does not say "already resent"; the new envelope is already in the inbox.
  }
  return { ok: true, id: written.id, sessionId: env.sessionId.toLowerCase(), original, origin: env.origin };
}
