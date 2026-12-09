import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BypassSettingsLedger,
  describeDrift,
  findSettingsDrift,
  fingerprintSettings,
  settingsFilesFor,
} from "../../src/unlock/bypass-settings.js";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(): { home: string; project: string; ledger: BypassSettingsLedger } {
  dir = mkdtempSync(join(tmpdir(), "wa-bypass-settings-"));
  const home = join(dir, "home");
  const project = join(dir, "proj");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), '{"theme":"dark"}');
  return { home, project, ledger: new BypassSettingsLedger(join(dir, "state", "bypass-settings.json")) };
}

describe("bypass settings fingerprint", () => {
  it("Given the same files, when fingerprinted twice, then the hash is stable and no content is kept", async () => {
    const { home, project } = setup();
    const files = settingsFilesFor({ home, projectDir: project });
    const a = await fingerprintSettings(files);
    const b = await fingerprintSettings(files);
    expect(a.hash).toBe(b.hash);
    expect(JSON.stringify(a)).not.toContain("dark");
    expect(a.files.filter((f) => f.sha256 === null)).toHaveLength(3);
  });

  it("Given a recorded grant, when a settings file changes or appears, then the drift names only that file", async () => {
    const { home, project, ledger } = setup();
    const fingerprint = await fingerprintSettings(settingsFilesFor({ home, projectDir: project }));
    await ledger.record({
      unlockId: "u1",
      targetKind: "session",
      targetId: "8f3c1d2e-0000-4000-8000-0000000000aa",
      recordedAt: 1,
      fingerprint,
    });
    expect(await findSettingsDrift(await ledger.list())).toEqual([]);

    writeFileSync(join(project, ".claude", "settings.local.json"), '{"hooks":{}}');
    const drift = await findSettingsDrift(await ledger.list());
    expect(drift).toHaveLength(1);
    expect(drift[0]?.changed).toEqual([join(project, ".claude", "settings.local.json")]);
    expect(describeDrift(drift)).toContain("session:8f3c1d2e");
  });

  it("Given a ledger, when a record is removed, then it no longer drifts and the file is 0600", async () => {
    const { home, ledger } = setup();
    const fingerprint = await fingerprintSettings(settingsFilesFor({ home }));
    await ledger.record({
      unlockId: "u1",
      targetKind: "run_kind",
      targetId: "delegated",
      recordedAt: 1,
      fingerprint,
    });
    expect(statSync(join(dir, "state", "bypass-settings.json")).mode & 0o777).toBe(0o600);
    await ledger.remove("u1");
    expect(await ledger.list()).toEqual([]);
  });
});
