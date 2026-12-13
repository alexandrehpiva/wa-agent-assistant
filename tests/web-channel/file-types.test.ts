import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanFileName, detectFileType } from "../../src/web-channel/file-types.js";
import {
  compoundFileBytes,
  docxBytes,
  elfBytes,
  gifBytes,
  jpegBytes,
  mp4AudioBytes,
  oggOpusBytes,
  pdfBytes,
  pngBytes,
  pptxBytes,
  textBytes,
  webmOpusBytes,
  webpBytes,
  windowsExecutableBytes,
  xlsxBytes,
  zipBytes,
} from "./file-fixtures.js";
import { tempDir } from "./helpers.js";

async function typeOf(bytes: Uint8Array): Promise<string | null> {
  const path = join(tempDir(), "sample");
  writeFileSync(path, bytes);
  return (await detectFileType(path, bytes.length))?.mime ?? null;
}

describe("the type is read from the bytes", () => {
  it.each([
    ["JPEG", jpegBytes(), "image/jpeg"],
    ["PNG", pngBytes(), "image/png"],
    ["GIF", gifBytes(), "image/gif"],
    ["WebP", webpBytes(), "image/webp"],
    ["PDF", pdfBytes(), "application/pdf"],
    ["Word", docxBytes(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["spreadsheet", xlsxBytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    [
      "presentation",
      pptxBytes(),
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
    ["ZIP", zipBytes({ "a.txt": "hello" }), "application/zip"],
    ["old Word", compoundFileBytes(["WordDocument"]), "application/msword"],
    ["old spreadsheet", compoundFileBytes(["Workbook"]), "application/vnd.ms-excel"],
    ["old presentation", compoundFileBytes(["PowerPoint Document"]), "application/vnd.ms-powerpoint"],
    ["RTF", textBytes("{\\rtf1 hello}"), "application/rtf"],
    ["plain text", textBytes("one line\nanother línha\n"), "text/plain"],
    [
      "UTF-8 with a byte order mark",
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a,b")]),
      "text/plain",
    ],
    ["Ogg Opus", oggOpusBytes(), "audio/ogg"],
    ["WebM Opus", webmOpusBytes(), "audio/webm"],
    ["MP4 audio", mp4AudioBytes(), "audio/mp4"],
  ])("Given a %s, When detected, Then it is %s", async (_name, bytes, mime) => {
    expect(await typeOf(bytes)).toBe(mime);
  });

  it.each([
    ["a Windows program", windowsExecutableBytes()],
    ["a Linux program", elfBytes()],
    ["a compound file that names no Office program", compoundFileBytes(["Installer"])],
    [
      "a video container that is not WebM",
      Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("matroska")]),
    ],
    ["invalid UTF-8", new Uint8Array([0xc3, 0x28, 0x61, 0x62])],
    ["text with a NUL", textBytes("abc\u0000def")],
  ])("Given %s, When detected, Then it is refused", async (_name, bytes) => {
    expect(await typeOf(bytes)).toBeNull();
  });

  it("Given a ZIP that names Office parts but has no content types, When detected, Then it is a plain ZIP", async () => {
    expect(await typeOf(zipBytes({ "word/document.xml": "x" }))).toBe("application/zip");
  });
});

describe("the name shown", () => {
  it.each([
    ["a/b/../c.pdf", "c.pdf"],
    ["C:\\Users\\me\\scan.pdf", "scan.pdf"],
    ["  spaced   out.txt ", "spaced out.txt"],
    [".hidden", "hidden"],
    ["gpj\u202Efdp.exe", "gpjfdp.exe"],
    ["tab\there.txt", "tabhere.txt"],
  ])("Given %j, When cleaned, Then it is %j", (raw, clean) => {
    expect(cleanFileName(raw, "file")).toBe(clean);
  });

  it("Given nothing usable, When cleaned, Then the fallback is used", () => {
    expect(cleanFileName("///", "file.pdf")).toBe("file.pdf");
    expect(cleanFileName("\u0000\u202E", "file.pdf")).toBe("file.pdf");
  });

  it("Given a very long name, When cleaned, Then it is cut to 255 characters and keeps its extension", () => {
    const clean = cleanFileName(`${"a".repeat(400)}.pdf`, "file");

    expect(Array.from(clean)).toHaveLength(255);
    expect(clean.endsWith(".pdf")).toBe(true);
  });
});
