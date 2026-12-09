/**
 * Record of the hash of the Claude settings at the moment a bypass is unlocked (no guard that blocks).
 *
 * Under bypass the only brakes left are the deny rules and the profile's tool list; the owner's settings
 * (`settings.json` and `settings.local.json`, both user-level and the session's project-level) can bring hooks
 * and permissions that change what runs. Only the HASH of those files (never the content) is stored when the
 * unlock is created, and `wa doctor` WARNS if they changed afterwards. Nothing is blocked: this is detection for
 * the owner to look at, not prevention.
 *
 * File: `<stateDir>/bypass-settings.json`, 0600, inside the state directory the assistant sandbox denies.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const BYPASS_SETTINGS_FILE = "bypass-settings.json";

export interface SettingsFileHash {
  path: string;
  /** `null` when the file does not exist (absence is also part of the fingerprint). */
  sha256: string | null;
}

export interface SettingsFingerprint {
  /** sha256 of the set (path + hash of each file, in order). */
  hash: string;
  files: SettingsFileHash[];
}

export interface BypassSettingsRecord {
  unlockId: string;
  targetKind: string;
  targetId: string;
  recordedAt: number;
  fingerprint: SettingsFingerprint;
}

export type ReadText = (file: string) => Promise<string | null>;

const readTextFs: ReadText = async (file) => {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
};

/** Settings files that apply to a session: the user's and, if any, the project's. */
export function settingsFilesFor(input: { home: string; projectDir?: string | null }): string[] {
  const files = [
    path.join(input.home, ".claude", "settings.json"),
    path.join(input.home, ".claude", "settings.local.json"),
  ];
  if (input.projectDir) {
    files.push(
      path.join(input.projectDir, ".claude", "settings.json"),
      path.join(input.projectDir, ".claude", "settings.local.json"),
    );
  }
  return files;
}

export async function fingerprintSettings(
  files: readonly string[],
  read: ReadText = readTextFs,
): Promise<SettingsFingerprint> {
  const hashed: SettingsFileHash[] = [];
  for (const file of files) {
    const text = await read(file);
    hashed.push({
      path: file,
      sha256: text === null ? null : createHash("sha256").update(text).digest("hex"),
    });
  }
  const hash = createHash("sha256")
    .update(hashed.map((f) => `${f.path}\0${f.sha256 ?? "-"}`).join("\n"))
    .digest("hex");
  return { hash, files: hashed };
}

export class BypassSettingsLedger {
  constructor(private readonly file: string) {}

  async list(): Promise<BypassSettingsRecord[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
      return Array.isArray(parsed) ? (parsed as BypassSettingsRecord[]) : [];
    } catch {
      return [];
    }
  }

  async record(entry: BypassSettingsRecord): Promise<void> {
    const rest = (await this.list()).filter((r) => r.unlockId !== entry.unlockId);
    await this.write([...rest, entry]);
  }

  async remove(unlockId: string): Promise<void> {
    const all = await this.list();
    const rest = all.filter((r) => r.unlockId !== unlockId);
    if (rest.length !== all.length) await this.write(rest);
  }

  private async write(records: BypassSettingsRecord[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }
}

export interface BypassSettingsDrift {
  record: BypassSettingsRecord;
  /** Paths whose hash changed since the unlock. */
  changed: string[];
}

/** Compares each record with the current state of the same files. Returns only those that changed. */
export async function findSettingsDrift(
  records: readonly BypassSettingsRecord[],
  read: ReadText = readTextFs,
): Promise<BypassSettingsDrift[]> {
  const drifted: BypassSettingsDrift[] = [];
  for (const record of records) {
    const now = await fingerprintSettings(
      record.fingerprint.files.map((f) => f.path),
      read,
    );
    if (now.hash === record.fingerprint.hash) continue;
    const before = new Map(record.fingerprint.files.map((f) => [f.path, f.sha256]));
    drifted.push({
      record,
      changed: now.files.filter((f) => before.get(f.path) !== f.sha256).map((f) => f.path),
    });
  }
  return drifted;
}

/** Text of the `wa doctor` warning (paths, never content). */
export function describeDrift(drifted: readonly BypassSettingsDrift[]): string {
  return drifted
    .map((d) => `${d.record.targetKind}:${d.record.targetId.slice(0, 8)} (${d.changed.join(", ")})`)
    .join("; ");
}
