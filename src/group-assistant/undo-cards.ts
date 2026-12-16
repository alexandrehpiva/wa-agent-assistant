/**
 * "Undo" card of the notice to the owner when the group assistant changes a routine's schedule. The daemon keeps only
 * its own facts (group, routine and the previous slots, read from the scheduler); no group text is kept here. The
 * owner answers the notice with "undo" (card interpreter) or with the digit 1 alone, and the slots go back as they
 * were. Several cards can stay open (one per change); the oldest leaves when the cap or the deadline is passed.
 */
import type { SlotState } from "./schedule.js";

/** Card validity: the owner may see the notice hours later. */
export const SCHEDULE_UNDO_TTL_MS = 12 * 3_600_000;
/** How many undo cards can be open at the same time. */
export const SCHEDULE_UNDO_MAX_OPEN = 5;

/** The undo digit: only 1, alone (closed format, no word). */
const UNDO_DIGIT = /^\s*1\s*[.!]?\s*$/;

export interface ScheduleUndoEntry {
  id: string;
  at: number;
  groupJid: string;
  routine: string;
  /** Slots from before the change. */
  previous: SlotState[];
  /** Text from before and after (from the scheduler), to say what was undone. */
  before: string;
  after: string;
}

export type NewScheduleUndo = Omit<ScheduleUndoEntry, "id" | "at">;

export class ScheduleUndoCards {
  private entries: ScheduleUndoEntry[] = [];
  private seq = 0;

  constructor(private readonly now: () => number) {}

  open(entry: NewScheduleUndo): string {
    this.seq += 1;
    const at = this.now();
    const id = `undo-${at}-${this.seq}`;
    this.entries = [...this.live(), { ...entry, id, at }].slice(-SCHEDULE_UNDO_MAX_OPEN);
    return id;
  }

  /** Open cards (expired ones leave). */
  briefs(): { id: string; routine: string }[] {
    return this.live().map((e) => ({ id: e.id, routine: e.routine }));
  }

  /** Open cards with their deadline, for the panel mirror (the words are the daemon's own, not the routine's name). */
  openRequests(): { id: string; expiresAt: number }[] {
    return this.live().map((e) => ({ id: e.id, expiresAt: e.at + SCHEDULE_UNDO_TTL_MS }));
  }

  count(): number {
    return this.live().length;
  }

  /** The open card of an id, without closing it. */
  peek(id: string): ScheduleUndoEntry | null {
    return this.live().find((e) => e.id === id) ?? null;
  }

  /** Closes the card and returns what it held (`null` if already closed or expired). */
  take(id: string): ScheduleUndoEntry | null {
    const found = this.peek(id);
    if (!found) return null;
    this.entries = this.entries.filter((e) => e.id !== id);
    return found;
  }

  /** The digit 1 alone with exactly ONE open card: returns its id. With several, the interpreter picks. */
  digitTarget(text: string): string | null {
    const open = this.live();
    return open.length === 1 && UNDO_DIGIT.test(text) ? (open[0]?.id ?? null) : null;
  }

  private live(): ScheduleUndoEntry[] {
    const limit = this.now() - SCHEDULE_UNDO_TTL_MS;
    this.entries = this.entries.filter((e) => e.at > limit);
    return this.entries;
  }
}
