import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GROUP_BROWSER_TMP_PREFIX,
  GROUP_PROFILE_TMP_PREFIX,
  STALE_TMP_AGE_MS,
  sweepStaleGroupTempDirs,
} from "../../../src/group-assistant/browser/tmp-sweep.js";

const roots: string[] = [];
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "sweep-test-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function folder(root: string, name: string, ageMs: number, now: number): string {
  const path = join(root, name);
  mkdirSync(path);
  writeFileSync(join(path, "Cookies"), "synthetic copy");
  const at = (now - ageMs) / 1000;
  utimesSync(path, at, at);
  return path;
}

describe("group browser leftovers in $TMPDIR", () => {
  it("given old leftover folders, when swept, then only the old group folders are removed", async () => {
    const root = makeRoot();
    const now = Date.now();
    const oldProfile = folder(root, `${GROUP_PROFILE_TMP_PREFIX}abc`, STALE_TMP_AGE_MS + 60_000, now);
    const oldBrowser = folder(root, `${GROUP_BROWSER_TMP_PREFIX}abc`, STALE_TMP_AGE_MS + 60_000, now);
    const running = folder(root, `${GROUP_PROFILE_TMP_PREFIX}live`, 60_000, now);
    const foreign = folder(root, "outra-coisa-antiga", STALE_TMP_AGE_MS * 3, now);

    const removed = await sweepStaleGroupTempDirs(root, now);

    expect(removed).toBe(2);
    expect(existsSync(oldProfile)).toBe(false);
    expect(existsSync(oldBrowser)).toBe(false);
    expect(existsSync(running)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
  });

  it("given a root folder that does not exist, when swept, then nothing happens and it does not throw", async () => {
    expect(await sweepStaleGroupTempDirs(join(tmpdir(), "nao-existe-wa-group"), Date.now())).toBe(0);
  });
});
