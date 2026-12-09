/**
 * One note per owner message and per session. The model once called `wa_sessions_inbox_send` twice in the same turn for
 * the same session: the first with the complaint's `ownerMessageIds`, the second with a "Complement" text that, in a
 * tainted run, the daemon replaces with the owner's literal message. Two notes with the same body went out, and the
 * owner got two confirmations.
 *
 * The key is structural: the ids of the owner messages that make up the body, or the hash of the body when it is model
 * text, plus the target session. It holds while the first note is valid (the inbox validity, `messageTtlHours`) and
 * while it is `pending` or `done`: a rejected or vanished note does not block a new send. In memory: a daemon restart
 * forgets the keys (the observed case is within the same turn, seconds apart).
 */
import { createHash } from "node:crypto";
import type { NoteState } from "./read-monitor.js";

/** Cap on remembered keys (the oldest leave first). */
export const RELAY_DEDUP_MAX = 500;

export interface RelayRecord {
  noteId: string;
  sessionId: string;
  at: number;
}

export interface RelayDedupOptions {
  now(): number;
  /** Validity of a note (the inbox's). */
  ttlMs(): number;
  /** State of the note in the spool. */
  state(sessionId: string, noteId: string): NoteState;
}

/** Key by the ids of the owner's messages (order and repetition do not matter). */
export function ownerMessagesKey(ids: readonly string[]): string {
  return `ids:${[...new Set(ids.map((id) => id.trim()))].sort().join(",")}`;
}

/** Key by the body (model text): whitespace normalized, hashed so the text is not stored. */
export function bodyKey(body: string): string {
  return `body:${createHash("sha256").update(body.replace(/\s+/g, " ").trim()).digest("hex")}`;
}

export class RelayDedup {
  private readonly entries = new Map<string, RelayRecord>();

  constructor(private readonly options: RelayDedupOptions) {}

  /** The earlier note with this key for this session, if it still holds; `null` = safe to deliver. */
  find(sessionId: string, key: string): RelayRecord | null {
    const id = `${sessionId.toLowerCase()}|${key}`;
    const found = this.entries.get(id);
    if (!found) return null;
    const expired = this.options.now() - found.at > this.options.ttlMs();
    let state: NoteState = "gone";
    try {
      state = this.options.state(found.sessionId, found.noteId);
    } catch {
      state = "gone";
    }
    if (expired || (state !== "pending" && state !== "done")) {
      this.entries.delete(id);
      return null;
    }
    return found;
  }

  remember(sessionId: string, key: string, noteId: string): void {
    const id = `${sessionId.toLowerCase()}|${key}`;
    this.entries.delete(id);
    this.entries.set(id, { noteId, sessionId: sessionId.toLowerCase(), at: this.options.now() });
    while (this.entries.size > RELAY_DEDUP_MAX) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
