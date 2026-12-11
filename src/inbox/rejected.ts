/**
 * Rejected notes: no owner note expires or is rejected silently.
 *
 * Whoever rejects writes the file to `rejected/` and, BESIDE it, a `<file>.reason` marker with the reason (`expired`,
 * `bad_signature`, `wrong_session`, `unsafe_file`, `invalid`), the time and who rejected it (`hook` or `daemon`), with
 * no content. The hook runs in the session process and does not talk to the daemon; the daemon finds out by looking at
 * `rejected/` in its periodic sweep and keeps, in a file of its own, which ones it already announced. The rejected
 * envelope stays intact (the same signed file), and the resend starts from it.
 *
 * The note text is only shown to the owner (and can only be resent) when the file is safe (a regular file owned by the
 * user, no group/other write, small) and the daemon's signature checks out: content without a valid signature may have
 * been planted and never goes back to the chat or to a session.
 */
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import {
  CONTEXT_SOURCES,
  INBOX_ORIGINS,
  type InboxEnvelope,
  MAX_BODY_CHARS,
  MAX_CONTEXT_CHARS,
  MAX_ENVELOPE_FILE_BYTES,
  SESSION_ID_PATTERN,
  verifyMac,
} from "./envelope.js";

export const REJECTION_REASONS = [
  "expired",
  "bad_signature",
  "wrong_session",
  "unsafe_file",
  "invalid",
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];
/** Reason read from the marker, or `unknown` (rejected before markers existed, or marker lost). */
export type NoteReason = RejectionReason | "unknown";
export const REJECTION_MARKER_SUFFIX = ".reason";
/** "Already resent" marker beside the rejected note (`{"v":1,"newId":...,"at":...}`): resend only once. */
export const RESENT_MARKER_SUFFIX = ".resent";
const MAX_FILE_BYTES = MAX_ENVELOPE_FILE_BYTES;
const MAX_MARKER_BYTES = 1024;

/** Only the envelopes (`<createdAt>-<id>.json`); markers beside them stay out of the counts and the sweeps. */
export function isEnvelopeFileName(name: string): boolean {
  return name.endsWith(".json");
}

export interface RejectionMarker {
  reason: RejectionReason;
  at: number;
  by: "hook" | "daemon";
}

/** Writes the marker beside the rejected note (0600, never overwrites). Best effort. */
export function writeRejectionMarker(dir: string, name: string, marker: RejectionMarker): void {
  try {
    writeFileSync(join(dir, `${name}${REJECTION_MARKER_SUFFIX}`), JSON.stringify({ v: 1, ...marker }), {
      mode: 0o600,
      flag: "wx",
    });
  } catch {
    // no marker: the notice goes out with "reason not recorded"
  }
}

function selfUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Regular file owned by the user, no group/other write, up to `maxBytes`. Never follows a link. */
function safeFile(path: string, maxBytes: number): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o022) !== 0 || st.size > maxBytes) return false;
    const uid = selfUid();
    return uid === null || st.uid === uid;
  } catch {
    return false;
  }
}

function readJson(path: string, maxBytes: number): unknown {
  if (!safeFile(path, maxBytes)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function readRejectionMarker(dir: string, name: string): RejectionMarker | null {
  const raw = readJson(join(dir, `${name}${REJECTION_MARKER_SUFFIX}`), MAX_MARKER_BYTES) as {
    v?: unknown;
    reason?: unknown;
    at?: unknown;
    by?: unknown;
  } | null;
  if (raw === null || raw.v !== 1) return null;
  if (!(REJECTION_REASONS as readonly unknown[]).includes(raw.reason)) return null;
  if (typeof raw.at !== "number" || (raw.by !== "hook" && raw.by !== "daemon")) return null;
  return { reason: raw.reason as RejectionReason, at: raw.at, by: raw.by };
}

function contextsShapeOk(list: unknown): boolean {
  if (!Array.isArray(list) || list.length > CONTEXT_SOURCES.length) return false;
  return list.every((c) => {
    if (typeof c !== "object" || c === null) return false;
    const ctx = c as { text?: unknown; source?: unknown; fromTaintedRun?: unknown };
    return (
      typeof ctx.text === "string" &&
      ctx.text.length > 0 &&
      ctx.text.length <= MAX_CONTEXT_CHARS &&
      (CONTEXT_SOURCES as readonly unknown[]).includes(ctx.source) &&
      typeof ctx.fromTaintedRun === "boolean"
    );
  });
}

/** Shape of a resend (v3): which note and when the original was. */
function resentShapeOk(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const r = value as { id?: unknown; createdAt?: unknown };
  return typeof r.id === "string" && r.id.length > 0 && r.id.length <= 100 && typeof r.createdAt === "number";
}

/**
 * Reads a rejected envelope and returns it only if the file is safe, the shape is that of a daemon envelope and the
 * signature matches the key. Anything else: `null` (the content is neither shown nor resent).
 */
export function readVerifiedEnvelope(path: string, key: Buffer): InboxEnvelope | null {
  const raw = readJson(path, MAX_FILE_BYTES);
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as InboxEnvelope & { resentFrom?: unknown };
  if (e.v !== 1 && e.v !== 2 && e.v !== 3) return null;
  if (e.taintedFromWeb !== false || !(INBOX_ORIGINS as readonly string[]).includes(e.origin)) return null;
  if (typeof e.id !== "string" || typeof e.createdAt !== "number" || typeof e.body !== "string") return null;
  if (typeof e.sessionId !== "string" || !SESSION_ID_PATTERN.test(e.sessionId)) return null;
  if (e.body.length === 0 || e.body.length > MAX_BODY_CHARS) return null;
  if (e.v === 1 && e.contexts !== undefined) return null;
  if (e.v >= 2 && !contextsShapeOk(e.contexts)) return null;
  if (e.v === 3 && !resentShapeOk(e.resentFrom)) return null;
  if (e.v !== 3 && e.resentFrom !== undefined) return null;
  try {
    return verifyMac(key, e) ? e : null;
  } catch {
    return null;
  }
}

export interface RejectedNote {
  /** `<session folder>/<file>`: identifies the rejected note in the notice registry. */
  key: string;
  /** Session folder in the spool (lowercase id). */
  folder: string;
  name: string;
  /** Note id, taken from the file name (`<createdAt>-<id>.json`). */
  id: string;
  createdAt: number;
  reason: NoteReason;
  rejectedAt: number | null;
  resent: boolean;
  /** Envelope with the signature checked, or `null` (text not shown, resend impossible). */
  envelope: InboxEnvelope | null;
}

function noteOf(root: string, folder: string, name: string, key: Buffer): RejectedNote | null {
  const at = Number(name.slice(0, 13));
  if (!Number.isFinite(at) || name[13] !== "-") return null;
  const id = name.slice(14, -".json".length);
  if (id.length === 0) return null;
  const dir = join(root, folder, "rejected");
  const marker = readRejectionMarker(dir, name);
  let resent = false;
  try {
    lstatSync(join(dir, `${name}${RESENT_MARKER_SUFFIX}`));
    resent = true;
  } catch {
    resent = false;
  }
  const envelope = readVerifiedEnvelope(join(dir, name), key);
  let reason: NoteReason = marker?.reason ?? "unknown";
  // Without a marker, what can be asserted: an unsafe file (we do not open it) or a signature that does not match.
  if (!marker && !safeFile(join(dir, name), MAX_FILE_BYTES)) reason = "unsafe_file";
  else if (!marker && envelope === null) reason = "bad_signature";
  return {
    key: `${folder}/${name}`,
    folder,
    name,
    id,
    createdAt: at,
    reason,
    rejectedAt: marker?.at ?? null,
    resent,
    envelope,
  };
}

/**
 * All rejected notes in the spool, oldest to newest. Never throws. The directories are listed asynchronously (the
 * scan runs in the daemon's event loop, once a minute and on demand); each note itself is read synchronously, and
 * there are only a few.
 */
export async function scanRejected(root: string, key: Buffer): Promise<RejectedNote[]> {
  const out: RejectedNote[] = [];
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
      names = await readdir(join(root, folder, "rejected"));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isEnvelopeFileName(name)) continue;
      const note = noteOf(root, folder, name, key);
      if (note) out.push(note);
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
}

// ---- notice registry --------------------------------------------------------------------------------------------

/** Minimum gap between two rejection notices: whatever arrives in between goes along in the next one (no flood). */
export const REJECTED_NOTICE_MIN_GAP_MS = 5 * 60_000;
/** On the first run (no registry), only notes from the last 48 h are announced; older ones are marked as seen. */
export const REJECTED_FIRST_RUN_WINDOW_MS = 48 * 3_600_000;

interface TrackerState {
  lastNoticeAt: number;
  seen: string[];
  /** Time of the notice before the last one (so `forget` can undo the gap). */
  previousNoticeAt?: number;
}

export interface RejectedNoticeTrackerOptions {
  statePath: string;
  now: () => number;
  minGapMs?: number;
  firstRunWindowMs?: number;
}

/**
 * Decides what to announce: each rejected note ONCE (registry in a daemon file, 0600; it survives a restart) and at
 * most one notice every `minGapMs` (those arriving in the gap go together in the next one). The state lives in memory
 * and the file is only the copy: a write failure does not make the notice repeat in this process.
 */
export class RejectedNoticeTracker {
  private state: TrackerState | null;

  constructor(private readonly opts: RejectedNoticeTrackerOptions) {
    this.state = this.load();
  }

  private load(): TrackerState | null {
    try {
      const raw = JSON.parse(readFileSync(this.opts.statePath, "utf8")) as Partial<TrackerState> & {
        v?: unknown;
      };
      if (raw.v !== 1 || !Array.isArray(raw.seen)) return null;
      return {
        lastNoticeAt: typeof raw.lastNoticeAt === "number" ? raw.lastNoticeAt : 0,
        seen: raw.seen.filter((k): k is string => typeof k === "string"),
      };
    } catch {
      return null;
    }
  }

  private save(state: TrackerState): void {
    try {
      mkdirSync(dirname(this.opts.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, lastNoticeAt: state.lastNoticeAt, seen: state.seen }), {
        mode: 0o600,
      });
      renameSync(tmp, this.opts.statePath);
    } catch {
      // the in-memory state still holds
    }
  }

  /** The rejected notes to announce now (already marked as announced), or an empty list. */
  take(notes: readonly RejectedNote[]): RejectedNote[] {
    const now = this.opts.now();
    const present = new Set(notes.map((n) => n.key));
    let state = this.state;
    if (state === null) {
      // First run: whatever is older than the window is marked as seen, without a notice.
      const window = this.opts.firstRunWindowMs ?? REJECTED_FIRST_RUN_WINDOW_MS;
      const old = notes
        .filter((n) => Math.max(n.createdAt, n.rejectedAt ?? 0) < now - window)
        .map((n) => n.key);
      state = { lastNoticeAt: 0, seen: old };
    }
    // Forgets what already left the spool (retention), so the registry does not grow.
    const seen = new Set(state.seen.filter((k) => present.has(k)));
    const fresh = notes.filter((n) => !seen.has(n.key));
    const gap = this.opts.minGapMs ?? REJECTED_NOTICE_MIN_GAP_MS;
    if (fresh.length === 0 || now - state.lastNoticeAt < gap) {
      this.state = { lastNoticeAt: state.lastNoticeAt, seen: [...seen] };
      if (this.state.seen.length !== state.seen.length || this.load() === null) this.save(this.state);
      return [];
    }
    for (const n of fresh) seen.add(n.key);
    this.state = { lastNoticeAt: now, seen: [...seen], previousNoticeAt: state.lastNoticeAt };
    this.save(this.state);
    return fresh;
  }

  /** The notice did not go out (WhatsApp down, for example): these become new again and the gap goes back to the previous one. */
  forget(keys: readonly string[]): void {
    const state = this.state;
    if (!state) return;
    const drop = new Set(keys);
    this.state = { lastNoticeAt: state.previousNoticeAt ?? 0, seen: state.seen.filter((k) => !drop.has(k)) };
    this.save(this.state);
  }
}

// ---- text for the owner -----------------------------------------------------------------------------------------

/** How many items the notice lists; the rest becomes "and N more" with the command that lists them all. */
export const REJECTED_NOTICE_MAX_ITEMS = 5;
const EXCERPT_CHARS = 280;

export function reasonText(reason: NoteReason, ttlHours: number): string {
  switch (reason) {
    case "expired":
      return t("inboxUnlock.rejected.reasons.expired", { hours: ttlHours });
    case "bad_signature":
      return t("inboxUnlock.rejected.reasons.badSignature");
    case "wrong_session":
      return t("inboxUnlock.rejected.reasons.wrongSession");
    case "unsafe_file":
      return t("inboxUnlock.rejected.reasons.unsafeFile");
    case "invalid":
      return t("inboxUnlock.rejected.reasons.invalid");
    default:
      return t("inboxUnlock.rejected.reasons.notRecorded");
  }
}

/** `24/11 at 14:05` in local time. */
export function whenText(epochMs: number): string {
  const iso = isoLocal(epochMs);
  return t("inboxUnlock.rejected.when", {
    day: iso.slice(8, 10),
    month: iso.slice(5, 7),
    time: iso.slice(11, 16),
  });
}

function excerpt(text: string): string {
  const flat = [...text]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c >= 32 && c !== 127;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...flat];
  return chars.length <= EXCERPT_CHARS
    ? flat
    : `${chars
        .slice(0, EXCERPT_CHARS - 1)
        .join("")
        .trimEnd()}…`;
}

/** Session name for the chat: no quotes or markup characters, up to 60 characters. */
export function shownSessionName(name: string): string {
  return name.replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

export interface NoticeItem {
  note: RejectedNote;
  sessionName: string;
  /** Number of the resend card, or `null` when it cannot be resent. */
  option: number | null;
}

function itemText(item: NoticeItem, ttlHours: number): string {
  const { note } = item;
  const head = t("inboxUnlock.rejected.item.head", {
    session: shownSessionName(item.sessionName),
    note: note.id.slice(0, 8),
    when: whenText(note.createdAt),
    reason: reasonText(note.reason, ttlHours),
  });
  const env = note.envelope;
  const label =
    env?.origin === "owner_chat"
      ? t("inboxUnlock.rejected.item.ownerText")
      : env?.origin === "watch_forward"
        ? t("inboxUnlock.rejected.item.teamsWatch")
        : t("inboxUnlock.rejected.item.assistantSummary");
  const body = env
    ? ` ${t("inboxUnlock.rejected.item.body", { label, text: excerpt(env.body) })}`
    : ` ${t("inboxUnlock.rejected.item.notShown")}`;
  const resent = note.resent ? ` ${t("inboxUnlock.rejected.item.alreadyResent")}` : "";
  return `${head}${body}${resent}`;
}

/**
 * Notice to the owner, written only by the daemon: session, time, reason and their text (or the assistant's summary) of
 * each rejected note, with the resend card number when it can be resent.
 */
export function rejectedNoticeText(items: readonly NoticeItem[], ttlHours: number, more = 0): string {
  const many = items.length + more > 1;
  const lead = many
    ? t("inboxUnlock.rejected.notice.leadMany", { count: items.length + more })
    : t("inboxUnlock.rejected.notice.leadOne");
  const lines = items.map(
    (item) => `${item.option !== null ? `${item.option}.` : "•"} ${itemText(item, ttlHours)}`,
  );
  if (more > 0) lines.push(t("inboxUnlock.rejected.notice.more", { more }));
  const options = items.filter((i) => i.option !== null);
  const tail =
    options.length === 0
      ? t("inboxUnlock.rejected.notice.noneResendable")
      : options.length === 1
        ? t("inboxUnlock.rejected.notice.resendOne", {
            option: options[0]?.option ?? "",
            note: options[0]?.note.id.slice(0, 8) ?? "",
          })
        : t("inboxUnlock.rejected.notice.resendMany");
  return [lead, ...lines, tail].join("\n");
}
