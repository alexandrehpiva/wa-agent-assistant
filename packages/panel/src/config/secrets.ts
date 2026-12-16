import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const DIR_MODE = 0o700;
export const SECRET_FILE_MODE = 0o600;

/** A random secret, 32 bytes as base64url. */
export function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
}

/** Writes a file readable only by the owner. An existing file is left untouched, except for its mode. */
export function writeFileOnce(path: string, content: string): boolean {
  if (existsSync(path)) {
    chmodSync(path, SECRET_FILE_MODE);
    return false;
  }
  writeFileSync(path, content, { mode: SECRET_FILE_MODE });
  chmodSync(path, SECRET_FILE_MODE);
  return true;
}

/** Writes a file readable only by the owner, replacing the previous content. */
export function writeFileReplacing(path: string, content: string): void {
  writeFileSync(path, content, { mode: SECRET_FILE_MODE });
  chmodSync(path, SECRET_FILE_MODE);
}

export function readTrimmed(path: string): string {
  return readFileSync(path, "utf8").trim();
}
