/** Byte fixtures for the file tests: small, valid enough for the signatures the store checks, never real content. */
import { crc32 } from "node:zlib";

const filler = (size: number, seed = 0x61): Uint8Array => new Uint8Array(size).fill(seed);

function withHead(head: readonly number[], size: number): Uint8Array {
  const bytes = filler(Math.max(size, head.length));
  bytes.set(head, 0);
  return bytes;
}

export function jpegBytes(size = 200): Uint8Array {
  return withHead([0xff, 0xd8, 0xff, 0xe0], size);
}

export function pngBytes(size = 200): Uint8Array {
  return withHead([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size);
}

export function gifBytes(): Uint8Array {
  return withHead([...Buffer.from("GIF89a")], 100);
}

export function webpBytes(): Uint8Array {
  const bytes = filler(100);
  bytes.set(Buffer.from("RIFF"), 0);
  bytes.set(Buffer.from("WEBP"), 8);
  return bytes;
}

/** A PDF header followed by filler. The seed makes two PDFs of one size differ. */
export function pdfBytes(size = 300, seed = 0x61): Uint8Array {
  const bytes = filler(size, seed);
  bytes.set(Buffer.from("%PDF-1.7\n"), 0);
  return bytes;
}

export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** The start of a Windows program: the "MZ" header, a NUL-rich body. */
export function windowsExecutableBytes(): Uint8Array {
  const bytes = new Uint8Array(512);
  bytes.set([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00], 0);
  return bytes;
}

/** The start of a Linux program: the ELF header. */
export function elfBytes(): Uint8Array {
  const bytes = new Uint8Array(512);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00], 0);
  return bytes;
}

export function oggOpusBytes(): Uint8Array {
  return withHead([...Buffer.from("OggS"), 0, 2], 200);
}

export function webmOpusBytes(): Uint8Array {
  const bytes = filler(200, 0);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  bytes.set(Buffer.from("webm"), 20);
  return bytes;
}

export function mp4AudioBytes(): Uint8Array {
  const bytes = filler(200, 0);
  bytes.set([0, 0, 0, 0x18], 0);
  bytes.set(Buffer.from("ftypM4A "), 4);
  return bytes;
}

/** A ZIP with stored entries; each entry is a name and some text. */
export function zipBytes(entries: Record<string, string>): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(content);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

export function docxBytes(): Uint8Array {
  return zipBytes({ "[Content_Types].xml": "<Types/>", "word/document.xml": "<w:document/>" });
}

export function xlsxBytes(): Uint8Array {
  return zipBytes({ "[Content_Types].xml": "<Types/>", "xl/workbook.xml": "<workbook/>" });
}

export function pptxBytes(): Uint8Array {
  return zipBytes({ "[Content_Types].xml": "<Types/>", "ppt/presentation.xml": "<p:presentation/>" });
}

/**
 * A minimal compound file (the container of the old Office formats) with one directory sector that names the given
 * streams: header, one FAT sector, one directory sector, 512-byte sectors.
 */
export function compoundFileBytes(streamNames: readonly string[]): Uint8Array {
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt32LE(1, 0x2c);
  header.writeUInt32LE(1, 0x30);
  header.fill(0xff, 0x4c, 0x4c + 109 * 4);
  header.writeUInt32LE(0, 0x4c);
  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0);
  fat.writeUInt32LE(0xfffffffe, 4 * 1);
  const directory = Buffer.alloc(512);
  ["Root Entry", ...streamNames].slice(0, 4).forEach((name, index) => {
    const nameBytes = Buffer.from(name, "utf16le");
    nameBytes.copy(directory, index * 128);
    directory.writeUInt16LE(nameBytes.length + 2, index * 128 + 64);
  });
  return Buffer.concat([header, fat, directory]);
}
