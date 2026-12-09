/**
 * The owner corrects the destination of a note ("not that one, the X one"). The daemon MOVES the signed note from one
 * inbox to another, with no new model text at all: the body, the origin and the model's context block go as they were
 * (signed again for the new session); the daemon block is replaced by the new session's (the old one talked about the
 * other session).
 *
 * No double delivery: the pending file is CLAIMED by a `rename` into the old session's `tmp/` before anything else, the
 * same atomic lock as the hook (whoever renames first wins). If the hook had already taken it (`done/`), the old session
 * has read it: the note goes as a copy to the new one and the result says so. If writing to the new one fails, the file
 * goes back to `pending/`.
 */
import { readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { InboxContext, InboxEnvelope } from "./envelope.js";
import { isEnvelopeFileName, readVerifiedEnvelope } from "./rejected.js";
import { type InboxSpoolWriter, type SpoolRefusal, sessionDir } from "./spool-writer.js";

export type MoveRefusal = "not_found" | "not_verifiable" | "same_session" | SpoolRefusal;

export type MoveResult =
  | {
      ok: true;
      /** Id of the new envelope, in the new session's inbox. */
      id: string;
      /** `moved`: left the old inbox unread. `copied`: the old session had already read it; the new one gets a copy. */
      mode: "moved" | "copied";
      origin: InboxEnvelope["origin"];
      contexts: ("model" | "daemon")[];
    }
  | { ok: false; reason: MoveRefusal };

export interface MoveInput {
  root: string;
  key: Buffer;
  writer: InboxSpoolWriter;
  fromSessionId: string;
  noteId: string;
  toSessionId: string;
  /** Owner proof built by the daemon (`buildOwnerOriginProof`), with `bodyIsOwnerVerbatim` equal to the note's origin. */
  ownerOriginFor: (origin: InboxEnvelope["origin"]) => unknown;
  /** Daemon block for the NEW session (its last notice), or `null`. */
  daemonContext: InboxContext | null;
}

function findByNoteId(dir: string, noteId: string): string | null {
  try {
    const wanted = `-${noteId.toLowerCase()}.json`;
    return readdirSync(dir).find((n) => isEnvelopeFileName(n) && n.toLowerCase().endsWith(wanted)) ?? null;
  } catch {
    return null;
  }
}

export function moveNote(input: MoveInput): MoveResult {
  const from = input.fromSessionId.toLowerCase();
  const to = input.toSessionId.toLowerCase();
  if (from === to) return { ok: false, reason: "same_session" };
  const pendingDir = sessionDir(input.root, from, "pending");
  const pendingName = findByNoteId(pendingDir, input.noteId);
  let claimed: string | null = null;
  let source: string | null = null;
  if (pendingName) {
    const moving = join(sessionDir(input.root, from, "tmp"), `${pendingName}.moving`);
    try {
      renameSync(join(pendingDir, pendingName), moving);
      claimed = moving;
      source = moving;
    } catch {
      // The hook took it between the listing and the rename: falls into the "already read" case below.
    }
  }
  if (!source) {
    const doneDir = sessionDir(input.root, from, "done");
    const doneName = findByNoteId(doneDir, input.noteId);
    if (!doneName) return { ok: false, reason: "not_found" };
    source = join(doneDir, doneName);
  }
  const putBack = (): void => {
    if (claimed && pendingName) {
      try {
        renameSync(claimed, join(pendingDir, pendingName));
      } catch {
        // Best effort: the file stays in tmp/, where the hook does not read (so it is not delivered twice).
      }
    }
  };
  const env = readVerifiedEnvelope(source, input.key);
  if (!env || env.sessionId.toLowerCase() !== from) {
    putBack();
    return { ok: false, reason: "not_verifiable" };
  }
  const modelContext = (env.contexts ?? []).find((c) => c.source === "model") ?? null;
  const written = input.writer.write({
    sessionId: to,
    origin: env.origin,
    body: env.body,
    ownerOrigin: input.ownerOriginFor(env.origin),
    contexts: [modelContext, input.daemonContext],
  });
  if (!written.ok) {
    putBack();
    return written;
  }
  if (claimed) {
    try {
      unlinkSync(claimed);
    } catch {
      // The old envelope stays in tmp/, where the hook does not read: no double delivery.
    }
  }
  return {
    ok: true,
    id: written.id,
    mode: claimed ? "moved" : "copied",
    origin: env.origin,
    contexts: written.contexts,
  };
}
