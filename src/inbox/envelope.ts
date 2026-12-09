/**
 * Envelope of the owner's messages to a Claude Code session (hook-based inbox). The daemon writes, the hook
 * reads. The HMAC-SHA256 signature covers the fields in the fixed order of `canonicalEnvelope` (a JSON list, with no
 * separator ambiguity). It only imports native node modules: the hook (`hook-cli.ts`) must stay a single, light
 * file, which is why it repeats `canonicalEnvelope`/`verifyMac` (a parity test watches them).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * v2: besides the text, the envelope carries the note's context (a separate field, written by the assistant or
 * attached by the daemon), covered by the signature. The hook still accepts v1 (notes pending from before the change).
 */
export const ENVELOPE_VERSION = 2;
/**
 * v3: resend of a rejected note by the owner. Same as v2 plus `resentFrom` (id and time of the original note), covered
 * by the signature. Only the resend uses v3; new notes remain v2.
 */
export const ENVELOPE_RESEND_VERSION = 3;

/** Which note and when the original was (the first one, even after several resends). */
export interface ResentFrom {
  id: string;
  createdAt: number;
}
/**
 * `watch_forward`: a request from a THIRD PARTY in a Teams chat, forwarded by the watch the owner configured
 * (`wa watch add|edit --work-session`, with the authenticator code). The body is fixed daemon text with the owner's
 * instructions for the watch; the third party's text and the model's summary go only in the context blocks. The owner
 * neither wrote nor decided the request.
 */
export const INBOX_ORIGINS = ["owner_chat", "assistant_run", "watch_forward"] as const;
export type InboxOrigin = (typeof INBOX_ORIGINS)[number];
/**
 * Cap on the note text. A 2000 limit blocked the transcript of a long audio message from the owner; it is now the same
 * cap as direct sending to a session (`wa_sessions_send_message`, 20 thousand characters, about 20 minutes of speech).
 */
export const MAX_BODY_CHARS = 20_000;
/**
 * Cap in bytes of the note file in the spool (hook and rejected-note reading). It fits the text at the cap, in UTF-8
 * of up to 4 bytes per character, plus the contexts, the signature and the JSON escaping.
 */
export const MAX_ENVELOPE_FILE_BYTES = 524_288;
/**
 * Cap on the note context. The daemon block carries the quoted messages whole (with audio transcripts), so the cap is
 * the same as the assistant's quote chain, 40 thousand characters, with a visible cut marker. The note file limit is
 * 512 KB so the text and both blocks fit in UTF-8.
 */
export const MAX_CONTEXT_CHARS = 40_000;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Note validity: a single setting (`assistant.inbox.messageTtlHours`) applies to the hook and to the daemon sweep.
 * Default 24 h (a note for a closed session is only read when the owner reopens it) and a 72 h cap.
 */
export const MESSAGE_TTL_DEFAULT_HOURS = 24;
export const MESSAGE_TTL_MAX_HOURS = 72;
export const HOUR_MS = 3_600_000;
/**
 * File the daemon writes at the spool root with the validity in force; the hook reads it on every call, so changing the
 * setting does not require reinstalling the hook (the `--ttl-ms` of the old command line only applies without this
 * file).
 */
export const HOOK_POLICY_FILE = "hook-policy.json";

/**
 * Who wrote the context: `model` = the assistant's model, from the recent conversation (it can be wrong); `daemon` =
 * the daemon, from a record of its own (the session question the owner answered, the message the owner quoted).
 */
export const CONTEXT_SOURCES = ["model", "daemon"] as const;
export type ContextSource = (typeof CONTEXT_SOURCES)[number];

export interface InboxContext {
  text: string;
  source: ContextSource;
  /** The model wrote in a run that read third-party content: the hook marks the block. */
  fromTaintedRun: boolean;
}

export interface InboxEnvelope {
  v: 1 | typeof ENVELOPE_VERSION | typeof ENVELOPE_RESEND_VERSION;
  id: string;
  /** Target session (Claude Code id). */
  sessionId: string;
  createdAt: number;
  origin: InboxOrigin;
  /** Always `false`: the text of a tainted run never goes in as the body. */
  taintedFromWeb: false;
  body: string;
  /**
   * v2: context blocks of the note, separate from the body, at most one per source (the model's and the daemon's can
   * coexist); empty list without context. Absent in v1.
   */
  contexts?: InboxContext[];
  /** v3: the original note the owner asked to resend. Absent in v1 and v2. */
  resentFrom?: ResentFrom;
  /** HMAC-SHA256 hex of the fields above. */
  mac: string;
}

export function canonicalEnvelope(e: Omit<InboxEnvelope, "mac">): string {
  const base = [e.v, e.id, e.sessionId, e.createdAt, e.origin, e.taintedFromWeb, e.body];
  if (e.v === 1) return JSON.stringify(base);
  const contexts = (e.contexts ?? []).map((c) => [c.text, c.source, c.fromTaintedRun]);
  if (e.v === 2) return JSON.stringify([...base, contexts]);
  const resent = e.resentFrom ? [e.resentFrom.id, e.resentFrom.createdAt] : null;
  return JSON.stringify([...base, contexts, resent]);
}

export function signEnvelope(key: Buffer, e: Omit<InboxEnvelope, "mac">): InboxEnvelope {
  const mac = createHmac("sha256", key).update(canonicalEnvelope(e)).digest("hex");
  return { ...e, mac };
}

export function verifyMac(key: Buffer, e: InboxEnvelope): boolean {
  const expected = createHmac("sha256", key).update(canonicalEnvelope(e)).digest();
  const given = Buffer.from(typeof e.mac === "string" ? e.mac : "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Creates the key (32 random bytes in hex, mode 0600) if it does not exist; the daemon calls it at startup. It never
 * overwrites an existing key (pending messages would become invalid).
 */
export function ensureKeyFile(path: string): Buffer {
  const existing = readKeyFile(path);
  if (existing !== null) return existing;
  if (existsSync(path)) {
    // Partial, short or loose-mode file: only recreates it if it is a regular file (never follows a link).
    const st = lstatSync(path);
    if (!st.isFile()) throw new Error("inbox key path is not a regular file");
    chmodSync(path, 0o600);
    const fixed = readKeyFile(path);
    if (fixed !== null) return fixed;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, key.toString("hex"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return key;
}

/** Reads the key if the file belongs to the current user and has no group/other access; otherwise `null`. */
export function readKeyFile(path: string): Buffer | null {
  try {
    const fd = openSync(path, "r");
    try {
      const st = fstatSync(fd);
      if ((st.mode & 0o077) !== 0) return null;
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    } finally {
      closeSync(fd);
    }
    const key = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
    return key.length >= 32 ? key : null;
  } catch {
    return null;
  }
}

/** Validity in hours clamped to the cap and to a minimum of 1 h; an invalid value becomes the default. */
export function clampTtlHours(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return MESSAGE_TTL_DEFAULT_HOURS;
  return Math.min(Math.max(1, Math.trunc(hours)), MESSAGE_TTL_MAX_HOURS);
}

/**
 * Publishes the validity in force for the hook (`<root>/hook-policy.json`, 0600, atomic swap by `rename`). The daemon
 * calls it when it turns the inbox on and on every configuration reload. Returns the written validity, in ms.
 */
export function writeHookPolicy(root: string, ttlHours: number): number {
  const ttlMs = clampTtlHours(ttlHours) * HOUR_MS;
  const file = join(root, HOOK_POLICY_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ v: 1, ttlMs }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return ttlMs;
}
