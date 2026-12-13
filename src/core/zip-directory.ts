/**
 * The central directory of a ZIP file, read without decompressing anything: the names and the sizes it declares. The
 * file type check (an Office file is a ZIP) and the guard against decompression bombs both read it. ZIP64 and a
 * directory that cannot be located are reported as `null`: callers decide what an unreadable directory means.
 */
import type { FileHandle } from "node:fs/promises";

const END_SIGNATURE = 0x06054b50;
const ENTRY_SIGNATURE = 0x02014b50;
const END_RECORD_BYTES = 22;
/** The end record sits in the last bytes: its fixed part plus the longest comment a ZIP may carry. */
const TAIL_BYTES = END_RECORD_BYTES + 65_535;
/** A central directory larger than this is not read (the real ones are a few kilobytes). */
export const ZIP_DIRECTORY_MAX_BYTES = 2 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  compressedBytes: number;
  uncompressedBytes: number;
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** The entries the central directory declares, or `null` when there is none to read (corrupt, or ZIP64). */
export async function readZipDirectory(handle: FileHandle, size: number): Promise<ZipEntry[] | null> {
  const tailLength = Math.min(size, TAIL_BYTES);
  const tail = await readAt(handle, size - tailLength, tailLength);
  let end = -1;
  for (let at = tail.length - END_RECORD_BYTES; at >= 0; at--) {
    if (tail.readUInt32LE(at) === END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryOffset = tail.readUInt32LE(end + 16);
  if (directorySize === 0xffffffff || directoryOffset === 0xffffffff) return null;
  if (directoryOffset + directorySize > size || directorySize > ZIP_DIRECTORY_MAX_BYTES) return null;
  const directory = await readAt(handle, directoryOffset, directorySize);
  const entries: ZipEntry[] = [];
  let at = 0;
  while (at + 46 <= directory.length && directory.readUInt32LE(at) === ENTRY_SIGNATURE) {
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    entries.push({
      name: directory.subarray(at + 46, at + 46 + nameLength).toString("utf8"),
      compressedBytes: directory.readUInt32LE(at + 20),
      uncompressedBytes: directory.readUInt32LE(at + 24),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
