import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WAVersion } from "baileys";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeLoggerOptions } from "../../src/core/log-redaction.js";
import {
  isAcceptableVersion,
  readLastGoodVersion,
  resolveWaVersion,
  type VersionFetchResult,
  VersionSourceName,
  writeLastGoodVersion,
} from "../../src/driver/wa-version.js";

const BUNDLED: WAVersion = [2, 3000, 1043857760];
const NEWER: WAVersion = [2, 3000, 1057583332];
const GOOD: WAVersion = [2, 3000, 1050000000];

let dir: string;
let path: string;
const log = { info: vi.fn(), warn: vi.fn() };
const ok = (version: WAVersion): VersionFetchResult => ({ version, isLatest: true });
const source = (name: VersionSourceName, fetch: () => Promise<VersionFetchResult>) => ({ name, fetch });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wa-version-"));
  path = join(dir, "wa-version.json");
  log.info.mockClear();
  log.warn.mockClear();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const resolve = (sources: ReturnType<typeof source>[], lastGoodPath?: string) =>
  resolveWaVersion({
    sources,
    bundled: BUNDLED,
    timeoutMs: 30,
    log,
    ...(lastGoodPath ? { lastGoodPath } : {}),
  });

describe("resolveWaVersion", () => {
  it("Given the first source is ok, When resolving, Then it uses the first and does not query the second", async () => {
    const second = vi.fn(async () => ok(GOOD));
    const result = await resolve([
      source(VersionSourceName.WhatsAppWeb, async () => ok(NEWER)),
      source(VersionSourceName.Baileys, second),
    ]);
    expect(result).toEqual({ version: NEWER, source: VersionSourceName.WhatsAppWeb });
    expect(second).not.toHaveBeenCalled();
  });

  it("Given the first source throws, When resolving, Then it uses the second and logs the reason", async () => {
    const result = await resolve([
      source(VersionSourceName.WhatsAppWeb, async () => Promise.reject(new TypeError("boom"))),
      source(VersionSourceName.Baileys, async () => ok(GOOD)),
    ]);
    expect(result.source).toBe(VersionSourceName.Baileys);
    expect(log.warn).toHaveBeenCalledWith(
      { source: VersionSourceName.WhatsAppWeb, reason: "error TypeError" },
      expect.any(String),
    );
  });

  it("Given the first source hangs, When resolving, Then it aborts via the signal, logs a timeout and uses the second", async () => {
    let aborted = false;
    const result = await resolveWaVersion({
      sources: [
        {
          name: VersionSourceName.WhatsAppWeb,
          fetch: (signal) =>
            new Promise<VersionFetchResult>(() => signal.addEventListener("abort", () => (aborted = true))),
        },
        source(VersionSourceName.Baileys, async () => ok(GOOD)),
      ],
      bundled: BUNDLED,
      timeoutMs: 30,
      log,
    });
    expect(result.source).toBe(VersionSourceName.Baileys);
    expect(aborted).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      { source: VersionSourceName.WhatsAppWeb, reason: "timeout" },
      expect.any(String),
    );
  });

  it("Given a failing HTTP status, When resolving, Then the reason is only the code", async () => {
    await resolve([
      source(VersionSourceName.Baileys, async () => ({
        version: BUNDLED,
        isLatest: false,
        error: { output: { statusCode: 404 }, message: "https://secret.example" },
      })),
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      { source: VersionSourceName.Baileys, reason: "http 404" },
      expect.any(String),
    );
  });

  it("Given all fail and a stored version exists, When resolving, Then it uses the stored one", async () => {
    await writeLastGoodVersion(path, GOOD);
    const result = await resolve(
      [source(VersionSourceName.Baileys, async () => Promise.reject(new Error("x")))],
      path,
    );
    expect(result).toEqual({ version: GOOD, source: VersionSourceName.LastGood });
  });

  it("Given all fail and the stored one is older than the bundled one, When resolving, Then it uses the bundled one", async () => {
    await writeLastGoodVersion(path, [2, 3000, 1000000000]);
    const result = await resolve([], path);
    expect(result).toEqual({ version: BUNDLED, source: VersionSourceName.Bundled });
  });

  it("Given all fail with nothing stored, When resolving, Then it uses the bundled one with a warning", async () => {
    const result = await resolve(
      [source(VersionSourceName.Baileys, async () => Promise.reject(new Error("x")))],
      path,
    );
    expect(result).toEqual({ version: BUNDLED, source: VersionSourceName.Bundled });
    expect(log.warn).toHaveBeenLastCalledWith(expect.any(Object), expect.stringContaining("bundled"));
  });

  it("Given a source returns an invalid version, When resolving, Then it rejects it and moves on to the next", async () => {
    const result = await resolve([
      source(VersionSourceName.WhatsAppWeb, async () => ok([2, 3000, 5])),
      source(VersionSourceName.Baileys, async () => ok([3, 1, 1057583332])),
      source(VersionSourceName.LastGood, async () => ok(GOOD)),
    ]);
    expect(result.source).toBe(VersionSourceName.LastGood);
  });
});

describe("isAcceptableVersion", () => {
  it.each([
    [[2, 3000, 1043857760], true],
    [[2, 3000, 1043857759], false],
    [[2, 3001, 1057583332], false],
    [[2, 3000, 1.5e9 + 0.5], false],
    [[2, 3000], false],
    [["2", 3000, 1057583332], false],
    [null, false],
  ])("Given %j, When checked, Then %s", (value, expected) => {
    expect(isAcceptableVersion(value, BUNDLED)).toBe(expected);
  });
});

describe("last known-good stored version", () => {
  it("Given a version, When storing, Then the file is 0600 with version and date", async () => {
    await writeLastGoodVersion(path, GOOD, () => new Date("2026-12-07T10:00:00Z"));
    expect(((await stat(path)).mode & 0o777).toString(8)).toBe("600");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      version: GOOD,
      savedAt: "2026-12-07T10:00:00.000Z",
    });
  });

  it("Given a newer stored one, When trying to store an older one, Then it keeps the newer one", async () => {
    await writeLastGoodVersion(path, NEWER);
    expect(await writeLastGoodVersion(path, BUNDLED)).toBe(false);
    expect(await readLastGoodVersion(path)).toEqual(NEWER);
  });

  it("Given a corrupt or invalid file, When reading, Then it returns undefined", async () => {
    await writeFile(path, "{not json");
    expect(await readLastGoodVersion(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ version: [9, 9, 9] }));
    expect(await readLastGoodVersion(path)).toBeUndefined();
  });
});

describe("version logging (phone mask must not hide it)", () => {
  it("Given the version as an array of numbers, When logging with the log mask, Then it appears in full", () => {
    const lines: string[] = [];
    const logger = pino({ ...safeLoggerOptions() }, { write: (line: string) => lines.push(line) });
    logger.info({ version: [...NEWER], phone: "5511999999999" }, "version");
    const entry = JSON.parse(lines[0] ?? "{}");
    expect(entry.version).toEqual(NEWER);
    expect(entry.phone).toBe("[redacted]");
  });
});
