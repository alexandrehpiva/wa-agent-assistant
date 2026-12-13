/**
 * What a file is, decided from its bytes. The chat accepts a short list of types (spec 3.2) and never trusts the name
 * or the type the browser declared: a program renamed to `.pdf` has the header of a program and is refused, a PNG named
 * `.pdf` is a PNG. This is a structural check of bytes (magic numbers, the central directory of a ZIP, the directory of
 * an old Office file, valid text), not a reading of words.
 */
import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import type { ChatFileKind } from "@wa-agent/contracts";

export interface DetectedType {
  mime: string;
  /** The extension the store gives the bytes on disk (never taken from the name the owner sent). */
  ext: string;
  kind: ChatFileKind;
}

const HEAD_BYTES = 64 * 1024;
const ZIP_TAIL_BYTES = 22 + 65_535;
const ZIP_DIRECTORY_MAX_BYTES = 2 * 1024 * 1024;
const OLE_SECTORS_MAX = 256;

const OOXML = {
  word: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ext: "docx",
    kind: "document",
  },
  sheet: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: "xlsx",
    kind: "document",
  },
  slides: {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ext: "pptx",
    kind: "document",
  },
} as const satisfies Record<string, DetectedType>;

const FILE_TYPES = {
  jpeg: { mime: "image/jpeg", ext: "jpg", kind: "image" },
  png: { mime: "image/png", ext: "png", kind: "image" },
  webp: { mime: "image/webp", ext: "webp", kind: "image" },
  gif: { mime: "image/gif", ext: "gif", kind: "image" },
  pdf: { mime: "application/pdf", ext: "pdf", kind: "document" },
  rtf: { mime: "application/rtf", ext: "rtf", kind: "document" },
  zip: { mime: "application/zip", ext: "zip", kind: "document" },
  doc: { mime: "application/msword", ext: "doc", kind: "document" },
  xls: { mime: "application/vnd.ms-excel", ext: "xls", kind: "document" },
  ppt: { mime: "application/vnd.ms-powerpoint", ext: "ppt", kind: "document" },
  text: { mime: "text/plain", ext: "txt", kind: "document" },
  ogg: { mime: "audio/ogg", ext: "ogg", kind: "audio" },
  webm: { mime: "audio/webm", ext: "webm", kind: "audio" },
  mp4: { mime: "audio/mp4", ext: "m4a", kind: "audio" },
} as const satisfies Record<string, DetectedType>;

/** The extension each type gets on disk, by mime (the manifest of a backup rebuilds the path from it). */
export const EXTENSION_BY_MIME: Readonly<Record<string, string>> = Object.fromEntries(
  [...Object.values(FILE_TYPES), ...Object.values(OOXML)].map((type) => [type.mime, type.ext]),
);

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean =>
  signature.every((byte, index) => bytes[at + index] === byte);

const ascii = (bytes: Uint8Array, from: number, to: number): string =>
  Buffer.from(bytes.subarray(from, to)).toString("latin1");

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Valid text: UTF-8 (or a UTF-16 byte order mark), no NUL and no control characters other than tab, line breaks and form feed. */
function looksLikeText(head: Uint8Array, complete: boolean): boolean {
  if (head.length === 0) return false;
  let bytes = Buffer.from(head);
  let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8";
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) bytes = bytes.subarray(3);
  else if (startsWith(bytes, [0xff, 0xfe])) {
    encoding = "utf-16le";
    bytes = bytes.subarray(2);
  } else if (startsWith(bytes, [0xfe, 0xff])) {
    encoding = "utf-16be";
    bytes = bytes.subarray(2);
  }
  if (encoding === "utf-8") {
    for (const byte of bytes) {
      if (byte === 0 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c)) {
        return false;
      }
    }
  }
  try {
    new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: !complete });
  } catch {
    return false;
  }
  return true;
}

/** The names in the central directory of a ZIP, or `null` when there is none to read (corrupt, or ZIP64). */
async function zipEntryNames(handle: FileHandle, size: number): Promise<string[] | null> {
  const tailLength = Math.min(size, ZIP_TAIL_BYTES);
  const tail = await readAt(handle, size - tailLength, tailLength);
  let end = -1;
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) === 0x06054b50) {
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
  const names: string[] = [];
  let at = 0;
  while (at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50) {
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    names.push(directory.subarray(at + 46, at + 46 + nameLength).toString("utf8"));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

async function classifyZip(handle: FileHandle, size: number): Promise<DetectedType> {
  const names = await zipEntryNames(handle, size);
  if (names?.includes("[Content_Types].xml")) {
    if (names.some((name) => name.startsWith("word/"))) return OOXML.word;
    if (names.some((name) => name.startsWith("xl/"))) return OOXML.sheet;
    if (names.some((name) => name.startsWith("ppt/"))) return OOXML.slides;
  }
  return FILE_TYPES.zip;
}

/**
 * The old binary Office formats live in a compound file; the names of its directory say which program wrote it. A
 * compound file whose directory names none of them (an installer, for instance) is not accepted.
 */
async function classifyCompoundFile(handle: FileHandle, size: number): Promise<DetectedType | null> {
  const header = await readAt(handle, 0, 512);
  if (header.length < 512) return null;
  const sectorSize = 1 << header.readUInt16LE(0x1e);
  if (sectorSize !== 512 && sectorSize !== 4096) return null;
  const fatSectors: number[] = [];
  const fatCount = Math.min(header.readUInt32LE(0x2c), 109);
  for (let index = 0; index < fatCount; index++) fatSectors.push(header.readUInt32LE(0x4c + index * 4));
  const entriesPerSector = sectorSize / 4;
  const fat = new Map<number, number>();
  for (const [fatIndex, sector] of fatSectors.entries()) {
    const offset = (sector + 1) * sectorSize;
    if (offset + sectorSize > size) return null;
    const data = await readAt(handle, offset, sectorSize);
    for (let index = 0; index < entriesPerSector; index++) {
      fat.set(fatIndex * entriesPerSector + index, data.readUInt32LE(index * 4));
    }
  }
  const names = new Set<string>();
  let sector = header.readUInt32LE(0x30);
  for (let hop = 0; hop < OLE_SECTORS_MAX && sector < 0xfffffffa; hop++) {
    const offset = (sector + 1) * sectorSize;
    if (offset + sectorSize > size) break;
    const data = await readAt(handle, offset, sectorSize);
    for (let entry = 0; entry + 128 <= data.length; entry += 128) {
      const nameLength = data.readUInt16LE(entry + 64);
      if (nameLength >= 2 && nameLength <= 64) {
        names.add(data.subarray(entry, entry + nameLength - 2).toString("utf16le"));
      }
    }
    const next = fat.get(sector);
    if (next === undefined) break;
    sector = next;
  }
  if (names.has("WordDocument")) return FILE_TYPES.doc;
  if (names.has("Workbook") || names.has("Book")) return FILE_TYPES.xls;
  if (names.has("PowerPoint Document")) return FILE_TYPES.ppt;
  return null;
}

/** The type of the bytes in a file on disk, or `null` when it is none of the accepted ones. */
export async function detectFileType(path: string, size: number): Promise<DetectedType | null> {
  const handle = await open(path, "r");
  try {
    const head = await readAt(handle, 0, Math.min(size, HEAD_BYTES));
    if (head.length === 0) return null;
    if (startsWith(head, [0xff, 0xd8, 0xff])) return FILE_TYPES.jpeg;
    if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return FILE_TYPES.png;
    if (ascii(head, 0, 6) === "GIF87a" || ascii(head, 0, 6) === "GIF89a") return FILE_TYPES.gif;
    if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") return FILE_TYPES.webp;
    if (ascii(head, 0, 5) === "%PDF-") return FILE_TYPES.pdf;
    if (ascii(head, 0, 5) === "{\\rtf") return FILE_TYPES.rtf;
    if (startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])) {
      return await classifyZip(handle, size);
    }
    if (startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
      return await classifyCompoundFile(handle, size);
    }
    if (ascii(head, 0, 4) === "OggS") return FILE_TYPES.ogg;
    if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) {
      return ascii(head, 0, 64).includes("webm") ? FILE_TYPES.webm : null;
    }
    if (ascii(head, 4, 8) === "ftyp") return FILE_TYPES.mp4;
    return looksLikeText(head, size <= HEAD_BYTES) ? FILE_TYPES.text : null;
  } finally {
    await handle.close();
  }
}

const NAME_MAX = 255;

/**
 * The name shown for a file: the base name only (no folder), no control or invisible formatting characters (a right to
 * left override must not reorder the extension), spaces collapsed, at most 255 characters keeping the end. It is never
 * used as a path. `fallback` is the name used when nothing usable is left.
 */
export function cleanFileName(raw: string, fallback: string): string {
  const base = raw.normalize("NFC").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  if (cleaned === "") return fallback;
  const chars = Array.from(cleaned);
  if (chars.length <= NAME_MAX) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
  return `${chars.slice(0, NAME_MAX - Array.from(extension).length).join("")}${extension}`;
}
