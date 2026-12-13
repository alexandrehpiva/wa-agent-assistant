/**
 * A decompression bomb in a Word file: the reader asks the central directory what the document would expand to before
 * `textutil` opens it, and refuses what a real document never declares (AC-C-30, the limit of the extractor).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  expandsTooMuch,
  MessageReader,
  type MessageReaderPorts,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_RATIO,
  ZIP_MAX_UNCOMPRESSED_BYTES,
} from "../../../src/agent/media-read/reader.js";
import { zipBytes } from "../../web-channel/file-fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "wa-zip-guard-"));
const signal = new AbortController().signal;

interface Declared {
  name: string;
  compressed: number;
  uncompressed: number;
}

/** A ZIP whose central directory declares the given sizes; the data itself is empty (nothing is ever unpacked). */
function declaring(entries: readonly Declared[], padding = 0): Buffer {
  const central: Buffer[] = [];
  let directorySize = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt32LE(entry.compressed, 20);
    header.writeUInt32LE(entry.uncompressed, 24);
    header.writeUInt16LE(name.length, 28);
    central.push(header, name);
    directorySize += 46 + name.length;
  }
  const head = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const body = Buffer.alloc(padding);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(head.length + body.length, 16);
  return Buffer.concat([head, body, ...central, end]);
}

function fileOf(name: string, bytes: Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

describe("the document guard reads only the central directory", () => {
  it("Given a real Word-like ZIP, When checked, Then it is not too expansive", async () => {
    expect(
      await expandsTooMuch(fileOf("real.docx", zipBytes({ "word/document.xml": "<w:document/>" }))),
    ).toBe(false);
  });

  it("Given a file that is not a ZIP, When checked, Then it is left alone", async () => {
    expect(await expandsTooMuch(fileOf("plain.rtf", Buffer.from("{\\rtf1 hello}")))).toBe(false);
  });

  it("Given a ZIP that declares gigabytes from a few kilobytes, When checked, Then it is refused", async () => {
    const bomb = declaring([{ name: "word/document.xml", compressed: 4_000, uncompressed: 4_000_000_000 }]);
    expect(await expandsTooMuch(fileOf("bomb.docx", bomb))).toBe(true);
  });

  it("Given a ZIP below the total limit but past the ratio, When checked, Then it is refused", async () => {
    const size = 1_000;
    const ratioBreaker = declaring([
      { name: "word/document.xml", compressed: 100, uncompressed: size * ZIP_MAX_RATIO * 2 },
    ]);
    expect(size * ZIP_MAX_RATIO * 2).toBeLessThan(ZIP_MAX_UNCOMPRESSED_BYTES);
    expect(await expandsTooMuch(fileOf("ratio.docx", ratioBreaker))).toBe(true);
  });

  it("Given a ZIP with too many files, When checked, Then it is refused", async () => {
    const many = declaring(
      Array.from({ length: ZIP_MAX_ENTRIES + 1 }, (_, index) => ({
        name: `f${index}.xml`,
        compressed: 10,
        uncompressed: 10,
      })),
    );
    expect(await expandsTooMuch(fileOf("many.docx", many))).toBe(true);
  });

  it("Given a ZIP whose directory cannot be read, When checked, Then it is refused (it cannot be checked)", async () => {
    const broken = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 0x61)]);
    expect(await expandsTooMuch(fileOf("broken.docx", broken))).toBe(true);
  });
});

describe("the reader refuses a bomb before textutil runs", () => {
  function reader(textutil: string): MessageReader {
    const ports: MessageReaderPorts = {
      selfJid: () => "5511900000000@s.whatsapp.net",
      message: async () => null,
      download: async () => {
        throw new Error("not used");
      },
      inboxRow: () => null,
      sentByDaemon: () => false,
      voice: { ensure: async () => ({ status: "failed", reason: "unused" }) },
      tools: { sips: null, pdftotext: null, textutil, ffmpeg: null },
      codeRequestPending: () => false,
      markTainted: () => undefined,
      chatFile: (id) => ({
        path: id,
        name: "contract.docx",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        kind: "document",
        origin: "owner",
      }),
    };
    return new MessageReader(ports);
  }

  it("Given a bomb, When it is read, Then the answer says it expands too much and the converter never ran", async () => {
    // `/usr/bin/false` would make a run end in "could not be converted": a different note proves it was never run.
    const path = fileOf(
      "bomb2.docx",
      declaring([{ name: "x", compressed: 10, uncompressed: 4_000_000_000 }]),
    );

    const out = await reader("/usr/bin/false").read({ messageId: path }, signal);

    expect(out.status).toBe("unsupported");
    expect(out.note).toContain("expands past the safe limit");
  });

  it("Given a Word file the converter cannot read, When it is read, Then the failure is the converter's, not the guard's", async () => {
    const path = fileOf("ok.docx", zipBytes({ "word/document.xml": "<w:document/>" }));

    const out = await reader("/usr/bin/false").read({ messageId: path }, signal);

    expect(out.note).not.toContain("expands past the safe limit");
  });
});
