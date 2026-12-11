/**
 * Waiting note + reopened session. A note left for a CLOSED session stays in `pending/`; when the owner reopens the
 * session and types nothing in it, nobody took the step that makes the hook deliver. The daemon's periodic sweep looks
 * for inboxes with a valid note in `pending/` and, if the session is open and idle in the Claude Code registry
 * (`~/.claude/sessions/<pid>.json`), rings its doorbell ONCE per note, with an hourly cap.
 *
 * The doorbell rings with the id of the newest note in the inbox; the hook delivers all pending ones in the turn it
 * opens. Every daemon doorbell (the one at write time and the one from this sweep) goes through the same registry, so it
 * never rings twice for the same note, not even after restarting the daemon.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SESSION_ID_PATTERN } from "./envelope.js";
import { isEnvelopeFileName } from "./rejected.js";

/** Cap on this sweep's doorbells per hour (all sessions combined). */
export const PENDING_RINGS_PER_HOUR = 6;
/** How long the registry remembers a rung note (longer than the validity cap, 72 h). */
const RING_MEMORY_MS = 96 * 3_600_000;
const HOUR_MS = 3_600_000;

export interface WaitingBox {
  /** Session folder in the spool (lowercase id). */
  sessionId: string;
  /** Id of the newest note still within its validity. */
  newestId: string;
  /** Ids of all the valid notes waiting (all get marked when the doorbell rings). */
  ids: string[];
}

/**
 * Inboxes with a note in `pending/` within its validity (by the `createdAt` in the name). Never throws. It lists
 * the directories asynchronously: the sweep runs in the daemon's event loop and must not hold it while the disk is
 * slow.
 */
export async function waitingBoxes(root: string, now: number, ttlMs: number): Promise<WaitingBox[]> {
  const out: WaitingBox[] = [];
  let folders: string[];
  try {
    folders = await readdir(root);
  } catch {
    return out;
  }
  for (const folder of folders) {
    if (!SESSION_ID_PATTERN.test(folder)) continue;
    let names: string[];
    try {
      names = await readdir(join(root, folder, "pending"));
    } catch {
      continue;
    }
    const valid = names
      .filter(isEnvelopeFileName)
      .map((name) => ({ at: Number(name.slice(0, 13)), id: name.slice(14, -".json".length) }))
      .filter((n) => Number.isFinite(n.at) && n.id.length > 0 && now - n.at <= ttlMs)
      .sort((a, b) => a.at - b.at);
    const newest = valid.at(-1);
    if (newest) out.push({ sessionId: folder, newestId: newest.id, ids: valid.map((v) => v.id) });
  }
  return out;
}

export interface PendingRingTrackerOptions {
  statePath: string;
  now: () => number;
  maxPerHour?: number;
}

/**
 * Registry of the doorbells (daemon file, 0600): which notes already got a doorbell and when the sweep rang. State is
 * in memory; the file is the copy that survives a restart.
 */
export class PendingRingTracker {
  private rung: Map<string, number>;
  private sweepRings: number[];

  constructor(private readonly opts: PendingRingTrackerOptions) {
    const loaded = this.load();
    this.rung = loaded.rung;
    this.sweepRings = loaded.sweepRings;
  }

  private load(): { rung: Map<string, number>; sweepRings: number[] } {
    try {
      const raw = JSON.parse(readFileSync(this.opts.statePath, "utf8")) as {
        v?: unknown;
        rung?: unknown;
        sweepRings?: unknown;
      };
      if (raw.v !== 1 || typeof raw.rung !== "object" || raw.rung === null) throw new Error("bad state");
      const rung = new Map<string, number>();
      for (const [id, at] of Object.entries(raw.rung as Record<string, unknown>))
        if (typeof at === "number") rung.set(id, at);
      const sweepRings = Array.isArray(raw.sweepRings)
        ? raw.sweepRings.filter((x): x is number => typeof x === "number")
        : [];
      return { rung, sweepRings };
    } catch {
      return { rung: new Map(), sweepRings: [] };
    }
  }

  private save(): void {
    const now = this.opts.now();
    for (const [id, at] of this.rung) if (now - at > RING_MEMORY_MS) this.rung.delete(id);
    this.sweepRings = this.sweepRings.filter((at) => now - at < HOUR_MS);
    try {
      mkdirSync(dirname(this.opts.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.statePath}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ v: 1, rung: Object.fromEntries(this.rung), sweepRings: this.sweepRings }),
        { mode: 0o600 },
      );
      renameSync(tmp, this.opts.statePath);
    } catch {
      // the in-memory state still holds
    }
  }

  /** Did any of these notes already get a doorbell? */
  anyRung(ids: readonly string[]): boolean {
    return ids.some((id) => this.rung.has(id));
  }

  /** Records the doorbell (from the write or from the sweep) for these notes. */
  record(ids: readonly string[], fromSweep = false): void {
    const now = this.opts.now();
    for (const id of ids) this.rung.set(id, now);
    if (fromSweep) this.sweepRings.push(now);
    this.save();
  }

  /** May the sweep still ring in this hour? */
  sweepAllowed(): boolean {
    const now = this.opts.now();
    const recent = this.sweepRings.filter((at) => now - at < HOUR_MS).length;
    return recent < (this.opts.maxPerHour ?? PENDING_RINGS_PER_HOUR);
  }
}

/**
 * Sweep plan: the inboxes whose newest note has not had a doorbell yet, in order, up to the hourly cap. The caller
 * checks that the session is open and idle before ringing, and only then records it (`record(..., true)`).
 */
export function boxesToRing(boxes: readonly WaitingBox[], tracker: PendingRingTracker): WaitingBox[] {
  if (!tracker.sweepAllowed()) return [];
  return boxes.filter((b) => !tracker.anyRung([b.newestId]));
}
