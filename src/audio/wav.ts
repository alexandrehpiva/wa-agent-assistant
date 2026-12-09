/** Minimal WAV (RIFF/PCM) header reader to get the audio duration without decoding. */
import { open } from "node:fs/promises";

const HEADER_BYTES = 4096;

/**
 * Duration in ms of a PCM WAV, from the `byteRate` of the `fmt ` chunk and the size of the `data` chunk.
 * `null` when the file is not a readable WAV (the caller decides what to use instead).
 */
export async function wavDurationMs(path: string): Promise<number | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(HEADER_BYTES, size));
    await handle.read(buffer, 0, buffer.length, 0);
    return parseWavDurationMs(buffer, size);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** Pure part of `wavDurationMs` (testable without a file). `fileSize` caps a declared `data` size larger than the file. */
export function parseWavDurationMs(header: Buffer, fileSize: number): number | null {
  if (
    header.length < 12 ||
    header.toString("ascii", 0, 4) !== "RIFF" ||
    header.toString("ascii", 8, 12) !== "WAVE"
  )
    return null;
  let offset = 12;
  let byteRate: number | null = null;
  while (offset + 8 <= header.length) {
    const id = header.toString("ascii", offset, offset + 4);
    const chunkSize = header.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 12 <= header.length) {
      byteRate = header.readUInt32LE(body + 8);
    } else if (id === "data") {
      if (!byteRate) return null;
      // ffmpeg writing to a pipe emits 0xFFFFFFFF; the real size is the rest of the file.
      const dataBytes = Math.min(chunkSize, Math.max(0, fileSize - body));
      return Math.round((dataBytes / byteRate) * 1000);
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  return null;
}
