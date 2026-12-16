/** Reads the files of the installable app straight from web/public and web/index.html. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

export const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");
export const PUBLIC_DIR = join(WEB_DIR, "public");

export interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

export interface Manifest {
  id: string;
  name: string;
  short_name: string;
  lang: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
}

export function readManifest(): Manifest {
  return JSON.parse(readFileSync(join(PUBLIC_DIR, "manifest.webmanifest"), "utf8")) as Manifest;
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height from the IHDR chunk, or null when the bytes are not a PNG. */
export function pngSize(bytes: Buffer): { width: number; height: number } | null {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

export function readPublic(name: string): Buffer {
  return readFileSync(join(PUBLIC_DIR, name));
}

/** Alpha of the top-left pixel of an 8-bit RGBA PNG made of one IDAT chunk (the first scanline has filter 0 here). */
export function cornerAlpha(bytes: Buffer): number {
  const at = bytes.indexOf(Buffer.from("IDAT"));
  const length = bytes.readUInt32BE(at - 4);
  const raw = inflateSync(bytes.subarray(at + 4, at + 4 + length));
  return raw[1 + 3] ?? -1;
}
