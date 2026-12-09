/**
 * Note read monitor: a small, light, temporary monitor that finds out whether a note was read and only tells the owner
 * if it really was not read after a while.
 *
 * After the daemon leaves a note that the session did not pick up right away (the doorbell did not confirm the read), it
 * schedules ONE in-memory check. At the due time it looks at the spool: the note file left `pending/` (the hook consumed
 * it into `done/`, or it was rejected or moved) = silence; still in `pending/` = a notice to the owner, with the session
 * and the time. A note never produces more than one notice.
 *
 * Before warning, ONE more try (`retry`: reopen the listed session or ring the doorbell again) and another check after
 * the same wait; only if it is still unread does the notice go out. The checks are kept in a file (`statePath`) and
 * survive a daemon restart.
 */
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Clock } from "../core/agent-ports.js";
import { sessionDir } from "./spool-writer.js";

export type NoteState = "pending" | "done" | "rejected" | "gone";

/** State of a note by file name (`<createdAt 13 digits>-<id>.json`) in each spool folder. */
export function noteState(root: string, sessionId: string, noteId: string): NoteState {
  const suffix = `-${noteId}.json`;
  for (const sub of ["pending", "done", "rejected"] as const) {
    try {
      if (readdirSync(sessionDir(root, sessionId.toLowerCase(), sub)).some((n) => n.endsWith(suffix)))
        return sub;
    } catch {
      // missing folder: keep looking
    }
  }
  return "gone";
}

/** Cap on checks scheduled at the same time (it is light: one timer and one folder read each). */
export const MAX_WATCHED_NOTES = 50;
/** Remembers the notes already warned about (one notice per note, even if someone asks to look again). */
const NOTIFIED_MEMORY = 200;

export interface ReadWatch {
  noteId: string;
  sessionId: string;
  sessionName: string;
  /** When the note was left (epoch ms). */
  leftAt: number;
  /** The session was working: it reads at the next step, so wait twice as long. */
  busy: boolean;
  /** 0 = first check; 1 = after the retry (the next one is the notice). */
  attempt?: number;
}

interface SavedWatch extends ReadWatch {
  dueAt: number;
}

export interface ReadMonitorOptions {
  clock: Clock;
  /** Minutes until the check (0 = off), read for every note (live configuration). */
  minutes: () => number;
  state: (sessionId: string, noteId: string) => NoteState;
  /** Sends the notice to the owner; a failure takes nothing down. */
  notify: (text: string) => Promise<void>;
  /** Short local time (`HH:MM`) for the sentence. */
  formatTime: (at: number) => string;
  logger?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  /**
   * One more try before the notice (reopen the listed session or ring again). `true` = tried, checks again after the
   * same wait; `false` = there was nothing to try, warn now. Absent = warn now.
   */
  retry?: (note: ReadWatch) => Promise<boolean>;
  /** File of the checks in progress (they survive a restart). Absent = in memory only. */
  statePath?: string;
}

export class InboxReadMonitor {
  private readonly timers = new Map<string, () => void>();
  private readonly due = new Map<string, SavedWatch>();
  private readonly notified: string[] = [];
  private stopped = false;

  constructor(private readonly options: ReadMonitorOptions) {}

  /** Schedules the check; `false` when off, repeated, already warned, or at the cap. */
  watch(note: ReadWatch): boolean {
    const minutes = this.options.minutes();
    if (this.stopped || minutes <= 0) return false;
    if (this.timers.has(note.noteId) || this.notified.includes(note.noteId)) return false;
    if (this.timers.size >= MAX_WATCHED_NOTES) return false;
    const waitMs = minutes * 60_000 * (note.busy ? 2 : 1);
    this.schedule({ ...note, attempt: note.attempt ?? 0, dueAt: this.options.clock.now() + waitMs });
    this.save();
    return true;
  }

  /** Resumes the checks saved by a previous process (overdue ones check right away). */
  restore(): number {
    const path = this.options.statePath;
    if (!path || this.stopped) return 0;
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return 0;
    }
    if (!Array.isArray(saved)) return 0;
    let count = 0;
    for (const raw of saved.slice(0, MAX_WATCHED_NOTES)) {
      const w = parseSaved(raw);
      if (!w || this.timers.has(w.noteId)) continue;
      this.schedule(w);
      count += 1;
    }
    return count;
  }

  private schedule(w: SavedWatch): void {
    const waitMs = Math.max(0, w.dueAt - this.options.clock.now());
    const cancel = this.options.clock.setTimer(() => {
      this.timers.delete(w.noteId);
      this.due.delete(w.noteId);
      this.save();
      void this.check(w);
    }, waitMs);
    this.timers.set(w.noteId, cancel);
    this.due.set(w.noteId, w);
  }

  private save(): void {
    const path = this.options.statePath;
    if (!path || this.stopped) return;
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.due.values()]), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      this.options.logger?.warn(
        { event: "inbox_read_watch_save_failed", err: String(error) },
        "inbox read watch",
      );
    }
  }

  get watching(): number {
    return this.timers.size;
  }

  stop(): void {
    this.stopped = true;
    this.due.clear();
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }

  private async check(note: ReadWatch): Promise<void> {
    if (this.stopped) return;
    let state: NoteState;
    try {
      state = this.options.state(note.sessionId, note.noteId);
    } catch {
      return;
    }
    this.options.logger?.info(
      { event: "inbox_read_check", state, attempt: note.attempt ?? 0 },
      "inbox read check",
    );
    if (state !== "pending") return;
    // One more try before the notice.
    if ((note.attempt ?? 0) === 0 && this.options.retry) {
      let retried = false;
      try {
        retried = await this.options.retry(note);
      } catch (error) {
        this.options.logger?.warn(
          { event: "inbox_read_retry_failed", err: String(error) },
          "inbox read retry",
        );
      }
      if (retried && !this.stopped) {
        const minutes = Math.max(1, this.options.minutes());
        this.schedule({
          ...note,
          attempt: 1,
          dueAt: this.options.clock.now() + minutes * 60_000 * (note.busy ? 2 : 1),
        });
        this.save();
        return;
      }
    }
    this.notified.push(note.noteId);
    if (this.notified.length > NOTIFIED_MEMORY) this.notified.shift();
    try {
      await this.options.notify(
        unreadNotice(note, this.options.formatTime(note.leftAt), this.options.clock.now()),
      );
    } catch (error) {
      this.options.logger?.warn(
        { event: "inbox_read_notice_failed", err: String(error) },
        "inbox read notice",
      );
    }
  }
}

function parseSaved(raw: unknown): SavedWatch | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!str(r.noteId) || !str(r.sessionId) || typeof r.sessionName !== "string") return null;
  if (!num(r.leftAt) || !num(r.dueAt) || typeof r.busy !== "boolean") return null;
  return {
    noteId: r.noteId,
    sessionId: r.sessionId,
    sessionName: r.sessionName.slice(0, 200),
    leftAt: r.leftAt,
    busy: r.busy,
    attempt: r.attempt === 1 ? 1 : 0,
    dueAt: r.dueAt,
  };
}

/** The sentence to the owner: natural, with the session and the time, and what they can do (without asking them to type anything fixed). */
export function unreadNotice(note: ReadWatch, leftAtText: string, now: number): string {
  const shown = note.sessionName.replace(/[<>"]/g, " ").trim();
  const minutes = Math.max(1, Math.round((now - note.leftAt) / 60_000));
  const tried = (note.attempt ?? 0) === 1 ? " I already tried to wake it once more, with no response." : "";
  return `Session "${shown}" has not read the note I left at ${leftAtText} yet (${minutes} min ago).${tried} It stays in the inbox and the session reads it at the next possible step; if you want, I can run it directly in the session or you can open the session.`;
}
