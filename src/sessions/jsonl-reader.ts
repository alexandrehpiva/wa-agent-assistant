/**
 * Streaming reader for Claude Code JSONL transcripts. It never loads the whole file: it reads in chunks,
 * assembles one line at a time and drops lines above the limit without storing them. It honors a byte budget
 * and a time budget, ignores entries of unknown type (the format is internal and changes between versions) and
 * survives a truncated last line (session still being written).
 */
import { createReadStream } from "node:fs";

export type JsonlEntry = Record<string, unknown> & { type: string };

export interface ScanOptions {
  /** Start position (bytes). */
  startOffset?: number;
  /** If the start falls in the middle of the file, the first (partial) line is dropped. */
  skipPartialFirstLine?: boolean;
  /** Budget of bytes read. */
  maxBytes: number;
  /** Time budget (ms, monotonic clock). */
  maxMs: number;
  /** A line larger than this is dropped without being stored. */
  maxLineBytes: number;
  /** Read chunk size. */
  chunkBytes?: number;
}

export interface ScanStats {
  bytesRead: number;
  lines: number;
  entries: number;
  skippedOversized: number;
  skippedInvalid: number;
  /** Largest number of bytes of a single line held in memory (evidence of bounded memory). */
  peakLineBufferBytes: number;
  stoppedBy: "eof" | "bytes" | "time" | "callback";
}

/** Called per valid entry; returning `false` ends the read. */
// biome-ignore lint/suspicious/noConfusingVoidType: the caller may simply return nothing
export type EntryHandler = (entry: JsonlEntry, rawLine: string) => boolean | void;

const DEFAULT_CHUNK = 256 * 1024;

export async function scanJsonl(path: string, opts: ScanOptions, onEntry: EntryHandler): Promise<ScanStats> {
  const stats: ScanStats = {
    bytesRead: 0,
    lines: 0,
    entries: 0,
    skippedOversized: 0,
    skippedInvalid: 0,
    peakLineBufferBytes: 0,
    stoppedBy: "eof",
  };
  const started = performance.now();
  const stream = createReadStream(path, {
    start: opts.startOffset ?? 0,
    highWaterMark: opts.chunkBytes ?? DEFAULT_CHUNK,
  });

  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let discarding = false;
  let dropFirst = Boolean(opts.skipPartialFirstLine && (opts.startOffset ?? 0) > 0);
  let stop = false;

  const handleLine = (buf: Buffer): void => {
    stats.lines += 1;
    if (buf.length === 0) return;
    const raw = buf.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      stats.skippedInvalid += 1;
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      stats.skippedInvalid += 1;
      return;
    }
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string") {
      stats.skippedInvalid += 1;
      return;
    }
    stats.entries += 1;
    if (onEntry(parsed as JsonlEntry, raw) === false) {
      stop = true;
      stats.stoppedBy = "callback";
    }
  };

  const take = (piece: Buffer): void => {
    if (discarding) return;
    if (pendingBytes + piece.length > opts.maxLineBytes) {
      discarding = true;
      pending = [];
      pendingBytes = 0;
      stats.skippedOversized += 1;
      return;
    }
    pending.push(piece);
    pendingBytes += piece.length;
    if (pendingBytes > stats.peakLineBufferBytes) stats.peakLineBufferBytes = pendingBytes;
  };

  const endLine = (): void => {
    if (dropFirst) {
      dropFirst = false;
    } else if (!discarding) {
      handleLine(pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes));
    }
    pending = [];
    pendingBytes = 0;
    discarding = false;
  };

  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      stats.bytesRead += chunk.length;
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, from);
        if (nl < 0) {
          take(chunk.subarray(from));
          break;
        }
        take(chunk.subarray(from, nl));
        endLine();
        if (stop) break;
        from = nl + 1;
      }
      if (stop) break;
      if (stats.bytesRead >= opts.maxBytes) {
        stats.stoppedBy = "bytes";
        break;
      }
      if (performance.now() - started >= opts.maxMs) {
        stats.stoppedBy = "time";
        break;
      }
    }
    // End of file without a trailing newline: last line (possibly truncated).
    if (stats.stoppedBy === "eof" && (pendingBytes > 0 || dropFirst) && !stop) endLine();
  } finally {
    stream.destroy();
  }
  return stats;
}
