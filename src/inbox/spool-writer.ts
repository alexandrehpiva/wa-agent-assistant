/**
 * Spool writer (daemon side). Layout: `<root>/<sessionId>/{tmp,pending,done,rejected}` (0700), one message per
 * file `<createdAt 13 digits>-<id>.json` (0600), written in `tmp/` and moved by `rename` (atomic: the hook never sees
 * a half-written file). The per-hour limit counts the spool files by name (without opening bodies), so it survives a
 * daemon restart.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  CONTEXT_SOURCES,
  type ContextSource,
  ENVELOPE_RESEND_VERSION,
  ENVELOPE_VERSION,
  type InboxContext,
  type InboxEnvelope,
  type InboxOrigin,
  MAX_BODY_CHARS,
  MAX_CONTEXT_CHARS,
  type ResentFrom,
  SESSION_ID_PATTERN,
  signEnvelope,
} from "./envelope.js";
import { FULL_TEXT_DIR } from "./hook-cli.js";
import { isOwnerOriginProof } from "./owner-origin.js";
import { isEnvelopeFileName, writeRejectionMarker } from "./rejected.js";

export const DEFAULT_MAX_PER_HOUR = 30;
const HOUR_MS = 3_600_000;

export type SpoolRefusal =
  | "no_owner_proof"
  | "invalid_session"
  | "empty_body"
  | "body_too_long"
  | "context_too_long"
  | "invalid_context"
  | "origin_mismatch"
  | "rate_limited"
  | "io_error";

/**
 * `contexts`: the sources of the context blocks that were actually written and signed (the sentence to the owner
 * comes from this, never from a model assumption).
 */
export type SpoolResult =
  | { ok: true; id: string; contexts: ContextSource[] }
  | { ok: false; reason: SpoolRefusal };

export interface SpoolWriterOptions {
  root: string;
  key: Buffer;
  now: () => number;
  maxPerHour?: number;
  newId?: () => string;
}

export interface SpoolWriteInput {
  sessionId: string;
  origin: InboxOrigin;
  body: string;
  /** Required: the daemon's `buildOwnerOriginProof`. Anything else is refused. */
  ownerOrigin: unknown;
  /**
   * Context blocks of the note (at most one per source: the model's and the daemon's), separate from the body and
   * signed with it; empty ones and `null` are dropped from the list.
   */
  contexts?: readonly (InboxContext | null | undefined)[];
  /** Resend by the owner of a rejected note; writes v3 with the id and time of the original. */
  resentFrom?: ResentFrom;
}

/** Normalized context: only edge whitespace is trimmed; empty is `null`. The hook strips controls and marks when displaying. */
function normalizeContext(context: InboxContext | null | undefined): InboxContext | null {
  if (!context) return null;
  const text = context.text.trim();
  if (text === "") return null;
  if (!CONTEXT_SOURCES.includes(context.source)) return null;
  return { text, source: context.source, fromTaintedRun: context.fromTaintedRun === true };
}

export function sessionDir(root: string, sessionId: string, sub: string): string {
  return join(root, sessionId, sub);
}

export class InboxSpoolWriter {
  private readonly maxPerHour: number;
  private readonly newId: () => string;

  constructor(private readonly options: SpoolWriterOptions) {
    this.maxPerHour = options.maxPerHour ?? DEFAULT_MAX_PER_HOUR;
    this.newId = options.newId ?? randomUUID;
  }

  write(input: SpoolWriteInput): SpoolResult {
    const proof = input.ownerOrigin;
    if (!isOwnerOriginProof(proof)) return { ok: false, reason: "no_owner_proof" };
    if (!SESSION_ID_PATTERN.test(input.sessionId)) return { ok: false, reason: "invalid_session" };
    const sessionId = input.sessionId.toLowerCase();
    if (input.origin === "owner_chat" && !proof.bodyIsOwnerVerbatim)
      return { ok: false, reason: "origin_mismatch" };
    // The watch proof only writes a note with the watch origin (it never becomes "owner text" or "summary").
    if (proof.kind === "owner_watch" && input.origin !== "watch_forward")
      return { ok: false, reason: "origin_mismatch" };
    if (input.body.trim().length === 0) return { ok: false, reason: "empty_body" };
    if (input.body.length > MAX_BODY_CHARS) return { ok: false, reason: "body_too_long" };
    const contexts: InboxContext[] = [];
    for (const raw of input.contexts ?? []) {
      const context = normalizeContext(raw);
      if (!context) continue;
      if (context.text.length > MAX_CONTEXT_CHARS) return { ok: false, reason: "context_too_long" };
      if (contexts.some((c) => c.source === context.source)) return { ok: false, reason: "invalid_context" };
      contexts.push(context);
    }
    const now = this.options.now();
    try {
      for (const sub of ["tmp", "pending", "done", "rejected"]) {
        const dir = sessionDir(this.options.root, sessionId, sub);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      if (this.countLastHour(sessionId, now) >= this.maxPerHour) return { ok: false, reason: "rate_limited" };
      const id = this.newId();
      const envelope: InboxEnvelope = signEnvelope(this.options.key, {
        v: input.resentFrom ? ENVELOPE_RESEND_VERSION : ENVELOPE_VERSION,
        id,
        sessionId: sessionId,
        createdAt: now,
        origin: input.origin,
        taintedFromWeb: false,
        body: input.body,
        contexts,
        ...(input.resentFrom
          ? { resentFrom: { id: input.resentFrom.id, createdAt: input.resentFrom.createdAt } }
          : {}),
      });
      const name = `${String(now).padStart(13, "0")}-${id}.json`;
      const tmp = join(sessionDir(this.options.root, sessionId, "tmp"), name);
      writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600, flag: "wx" });
      renameSync(tmp, join(sessionDir(this.options.root, sessionId, "pending"), name));
      return { ok: true, id, contexts: contexts.map((c) => c.source) };
    } catch {
      return { ok: false, reason: "io_error" };
    }
  }

  private countLastHour(sessionId: string, now: number): number {
    let count = 0;
    for (const sub of ["pending", "done", "rejected"]) {
      for (const name of readdirSync(sessionDir(this.options.root, sessionId, sub))) {
        if (!isEnvelopeFileName(name)) continue; // markers beside the rejected note do not count
        const at = Number(name.slice(0, 13));
        if (Number.isFinite(at) && at > now - HOUR_MS) count++;
      }
    }
    return count;
  }
}

export interface SpoolSweepResult {
  /** Owner messages that expired without the session consuming them (the owner should be told). */
  expiredOwnerMessages: number;
  pruned: number;
}

/**
 * Periodic spool maintenance: moves to `rejected/` whatever outlived the TTL without being consumed (counting the
 * owner's, with the `expired` reason marker) and deletes from `done/` and `rejected/` whatever passed the retention
 * (markers too, through the same prefix). The names carry the `createdAt`.
 *
 * It runs inside the daemon's event loop once a minute and touches a few hundred directory entries, so every file
 * operation is asynchronous: on a loaded Mac one synchronous call can take milliseconds, and a few hundred of them in a
 * row used to leave `/health` and every client without an answer for seconds. Between two operations the loop serves
 * whoever is waiting.
 */
export async function sweepSpool(
  root: string,
  options: { now: number; ttlMs: number; retentionMs: number },
): Promise<SpoolSweepResult> {
  const result: SpoolSweepResult = { expiredOwnerMessages: 0, pruned: 0 };
  const sessions = await namesIn(root);
  if (sessions === null) return result;
  for (const session of sessions) {
    if (!SESSION_ID_PATTERN.test(session)) continue;
    const pending = sessionDir(root, session, "pending");
    for (const name of (await namesIn(pending)) ?? []) {
      if (!isEnvelopeFileName(name)) continue;
      const at = Number(name.slice(0, 13));
      if (!Number.isFinite(at) || options.now - at <= options.ttlMs) continue;
      try {
        let ownerChat = false;
        try {
          ownerChat =
            (JSON.parse(await readFile(join(pending, name), "utf8")) as { origin?: string }).origin ===
            "owner_chat";
        } catch {
          ownerChat = false;
        }
        const rejectedDir = sessionDir(root, session, "rejected");
        await rename(join(pending, name), join(rejectedDir, name));
        // The reason is kept beside it, for the notice to the owner.
        writeRejectionMarker(rejectedDir, name, { reason: "expired", at: options.now, by: "daemon" });
        if (ownerChat) result.expiredOwnerMessages++;
      } catch {
        // vanished or the hook consumed it meanwhile: keep going
      }
    }
    for (const sub of ["done", "rejected", FULL_TEXT_DIR]) {
      const dir = sessionDir(root, session, sub);
      for (const name of (await namesIn(dir)) ?? []) {
        const at = Number(name.slice(0, 13));
        if (!Number.isFinite(at) || options.now - at <= options.retentionMs) continue;
        try {
          await rm(join(dir, name), { force: true });
          result.pruned++;
        } catch {
          // best effort
        }
      }
    }
  }
  return result;
}

/** Names inside a directory, or `null` when it does not exist (or cannot be read). */
async function namesIn(dir: string): Promise<string[] | null> {
  try {
    return await readdir(dir);
  } catch {
    return null;
  }
}
