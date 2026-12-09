/**
 * Context pack for a reply suggestion (the core "no hallucination" requirement). Built by the DAEMON, read-only:
 * - the last K messages of the chat, with sender and time (third-party text: data);
 * - the owner's own earlier replies in that chat (their tone);
 * - burst audio transcribed by the assistant pipeline, with a low-confidence warning;
 * - sources declared on the watch: Claude Code sessions (end of the transcript) and files or folders inside
 *   `assistant.sessions.roots`, outside the denied patterns, with a size cap.
 * Each item has a short id (M3, R1, S1, F2) that the suggestion must cite as its basis. The executor gets no
 * tools: everything it knows is here, and the daemon verifies the draft against this same pack.
 */
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { formatLocal } from "../agent/daemon-state.js";
import type { Message } from "../core/types.js";
import type { ChatBurst, WatchJob, WatchTarget } from "./types.js";

export const CONTEXT_ITEM_KINDS = ["message", "owner_reply", "session", "file"] as const;
export type ContextItemKind = (typeof CONTEXT_ITEM_KINDS)[number];

export interface ContextItem {
  id: string;
  kind: ContextItemKind;
  /** Who or what ("Bruno 14:02", "you 13:10", "session Architecture", "file notes.md"). */
  label: string;
  text: string;
  /** Message of the burst (the one asking for a reply). */
  inBurst?: boolean;
}

export interface ContextPack {
  items: ContextItem[];
  /** Ids of the burst messages. */
  burstIds: string[];
  /** Audio transcripts with low confidence (ids). */
  lowConfidence: string[];
  /** Some source was cut by the cap. */
  truncated: boolean;
}

export interface TranscriptOut {
  text: string;
  durationMs: number;
  language: string | null;
}

export interface ContextPorts {
  /** Chat messages, newest first (like `listMessages`). */
  listMessages(input: { chat: string; limit: number; fromMe?: boolean; before?: number }): Promise<Message[]>;
  /** Transcript of an audio message; `null` when unavailable. */
  transcribe?(message: Message): Promise<TranscriptOut | null>;
  /** End of a Claude Code session transcript (already redacted); `null` when it cannot be read. */
  readSession?(sessionId: string, maxChars: number): Promise<{ name: string; text: string } | null>;
  /** Allowed roots for files (`assistant.sessions.roots`) and denied patterns. */
  fileScope(): { roots: readonly string[]; isDenied(p: string): boolean };
  /** Expected transcription language (`assistant.audio.language`). */
  audioLanguage?: string | null;
}

/** Cap of each message in the pack (also in the Teams pack). */
export const MESSAGE_CHARS = 1200;
const MAX_AUDIO_PER_BURST = 3;
const FILE_EXTENSIONS = new Set([".md", ".txt", ".markdown", ".json", ".yaml", ".yml", ".csv"]);
const SECRET_NAME =
  /(^|[._-])(env|secret|secrets|credential|credentials|token|tokens|key|keys|password|passwd)([._-]|$)|\.pem$|\.key$|id_rsa|id_ed25519/i;
const MAX_FILES_PER_DIR = 6;
/** Speech with fewer characters than this per second of audio is suspect (noise, cut-off, another language). */
const LOW_CONFIDENCE_CHARS_PER_SEC = 4;

/** Cuts at `max` characters and says how much was left out. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  const chars = [...text];
  if (chars.length <= max) return { text, cut: false };
  return {
    text: `${chars.slice(0, max).join("")} [cut: ${max} of ${chars.length} characters]`,
    cut: true,
  };
}

function describeMedia(m: Message): string {
  const caption = m.text?.trim() ? `, caption: ${m.text.trim()}` : "";
  switch (m.kind) {
    case "image":
      return `[image${caption}] (the image content was not seen)`;
    case "video":
      return `[video${caption}] (the video content was not seen)`;
    case "document":
      return `[document ${m.media?.fileName ?? "unnamed"}${caption}] (the content was not read)`;
    case "sticker":
      return "[sticker]";
    default:
      return m.text?.trim() ? m.text : `[${m.kind}]`;
  }
}

function lowConfidence(t: TranscriptOut, expected: string | null | undefined): boolean {
  const seconds = Math.max(1, t.durationMs / 1000);
  if (t.text.trim().length < 3) return true;
  if (t.text.trim().length / seconds < LOW_CONFIDENCE_CHARS_PER_SEC && seconds > 4) return true;
  return Boolean(expected && t.language && !t.language.toLowerCase().startsWith(expected.toLowerCase()));
}

async function insideRoots(file: string, roots: readonly string[]): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    return null;
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, real);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return real;
  }
  return null;
}

async function readHead(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Reads the context files: only inside the roots (by `realpath`, which follows symlinks), outside the denied
 * patterns, text only and never a file with a secret-like name. Folder: the most recent text files of the first level.
 */
export async function readContextFiles(
  paths: readonly string[],
  scope: { roots: readonly string[]; isDenied(p: string): boolean },
  budget: number,
): Promise<{ files: { name: string; text: string }[]; refused: string[]; truncated: boolean }> {
  const files: { name: string; text: string }[] = [];
  const refused: string[] = [];
  let left = budget;
  let truncated = false;
  if (scope.roots.length === 0) return { files, refused: [...paths], truncated };
  const readOne = async (file: string): Promise<void> => {
    if (left <= 0) {
      truncated = true;
      return;
    }
    const base = path.basename(file);
    if (!FILE_EXTENSIONS.has(path.extname(file).toLowerCase()) || SECRET_NAME.test(base)) return;
    const real = await insideRoots(file, scope.roots);
    if (real === null || scope.isDenied(real)) {
      refused.push(file);
      return;
    }
    const raw = await readHead(real, Math.min(left * 4, 256 * 1024)).catch(() => "");
    const cut = clip(raw, left);
    truncated ||= cut.cut;
    left -= [...cut.text].length;
    files.push({ name: base, text: cut.text });
  };
  for (const p of paths) {
    const real = await insideRoots(p, scope.roots);
    if (real === null || scope.isDenied(real)) {
      refused.push(p);
      continue;
    }
    const info = await stat(real).catch(() => null);
    if (info?.isFile()) await readOne(real);
    else if (info?.isDirectory()) {
      const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
      const candidates: { file: string; mtime: number }[] = [];
      for (const e of entries) {
        if (!e.isFile() || e.name.startsWith(".")) continue;
        const file = path.join(real, e.name);
        const s = await stat(file).catch(() => null);
        if (s) candidates.push({ file, mtime: s.mtimeMs });
      }
      candidates.sort((a, b) => b.mtime - a.mtime);
      for (const c of candidates.slice(0, MAX_FILES_PER_DIR)) await readOne(c.file);
    }
  }
  return { files, refused, truncated };
}

/** Builds the pack for a burst. The failure of an optional source (session, file, audio) never takes down the rest. */
export async function buildContextPack(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  ports: ContextPorts,
  now: number,
): Promise<ContextPack> {
  const items: ContextItem[] = [];
  const burstIds: string[] = [];
  const lowConf: string[] = [];
  let truncated = false;

  const recent = (await ports.listMessages({ chat: target.chatJid, limit: job.context.messages })).reverse();
  let audioDone = 0;
  let n = 0;
  for (const m of recent) {
    n += 1;
    const id = `M${n}`;
    const inBurst = !m.fromMe && m.seq >= burst.firstSeq && m.seq <= burst.lastSeq;
    const who = m.fromMe
      ? "you"
      : target.kind === "group"
        ? m.senderName?.trim() || "participant"
        : target.label;
    let text = describeMedia(m);
    if (
      (m.kind === "voice" || m.kind === "audio") &&
      inBurst &&
      ports.transcribe &&
      audioDone < MAX_AUDIO_PER_BURST
    ) {
      audioDone += 1;
      const t = await ports.transcribe(m).catch(() => null);
      if (t) {
        const low = lowConfidence(t, ports.audioLanguage);
        if (low) lowConf.push(id);
        text = `[transcribed audio${low ? ", LOW CONFIDENCE: may contain errors" : ""}] ${t.text.trim()}`;
      } else {
        text = "[audio I could not transcribe]";
      }
    }
    const cut = clip(text, MESSAGE_CHARS);
    truncated ||= cut.cut;
    items.push({
      id,
      kind: "message",
      label: `${who} ${formatLocal(m.timestamp, now)}`,
      text: cut.text,
      inBurst,
    });
    if (inBurst) burstIds.push(id);
  }

  // The owner's earlier replies in this chat, older than the window above (their tone).
  if (job.context.ownerReplies > 0) {
    const oldest = recent[0]?.timestamp;
    const replies = (
      await ports.listMessages({
        chat: target.chatJid,
        limit: job.context.ownerReplies,
        fromMe: true,
        ...(oldest !== undefined ? { before: oldest } : {}),
      })
    ).reverse();
    replies.forEach((m, i) => {
      if (!m.text?.trim()) return;
      const cut = clip(m.text, 600);
      items.push({
        id: `R${i + 1}`,
        kind: "owner_reply",
        label: `you ${formatLocal(m.timestamp, now)}`,
        text: cut.text,
      });
    });
  }

  truncated = (await appendSourceItems(job, ports, items)) || truncated;
  return { items, burstIds, lowConfidence: lowConf, truncated };
}

/**
 * Sources declared on the watch (sessions S* and files F*), at the end of the pack and within the character cap.
 * Serves both the WhatsApp and the Teams pack. Returns whether any source was cut.
 */
export async function appendSourceItems(
  job: WatchJob,
  ports: Pick<ContextPorts, "readSession" | "fileScope">,
  items: ContextItem[],
): Promise<boolean> {
  let truncated = false;
  let budget = job.context.maxChars;
  for (const [i, sessionId] of job.context.sessions.entries()) {
    if (!ports.readSession || budget <= 0) break;
    const read = await ports.readSession(sessionId, Math.min(budget, 8000)).catch(() => null);
    if (!read) continue;
    const cut = clip(read.text, budget);
    truncated ||= cut.cut;
    budget -= [...cut.text].length;
    items.push({ id: `S${i + 1}`, kind: "session", label: `session ${read.name}`, text: cut.text });
  }
  if (job.context.paths.length > 0 && budget > 0) {
    const read = await readContextFiles(job.context.paths, ports.fileScope(), budget);
    truncated ||= read.truncated;
    read.files.forEach((f, i) => {
      items.push({ id: `F${i + 1}`, kind: "file", label: `file ${f.name}`, text: f.text });
    });
  }
  return truncated;
}
