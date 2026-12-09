import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDeniedRequestMemory,
  DENIED_REQUEST_MEMORY_MS,
  deniedRequestsPath,
} from "../../src/daemon/gate-denied-requests.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("denied request memory", () => {
  it("Given a remembered request, When asked within 24 hours, Then it is recently denied, and only that one", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-denied-"));
    let now = 1_000;
    const memory = createDeniedRequestMemory(dir, () => now);

    await memory.remember("aaa");
    now += DENIED_REQUEST_MEMORY_MS - 1;

    expect(await memory.recentlyDenied("aaa")).toBe(true);
    expect(await memory.recentlyDenied("bbb")).toBe(false);
    expect(statSync(deniedRequestsPath(dir)).mode & 0o777).toBe(0o600);
  });

  it("Given 24 hours passed, When asked, Then it is no longer denied", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-denied-"));
    let now = 1_000;
    const memory = createDeniedRequestMemory(dir, () => now);

    await memory.remember("aaa");
    now += DENIED_REQUEST_MEMORY_MS;

    expect(await memory.recentlyDenied("aaa")).toBe(false);
  });

  it("Given a corrupt file, When asked, Then it reads as empty and remembering rewrites it", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-denied-"));
    writeFileSync(deniedRequestsPath(dir), "{not json");
    const memory = createDeniedRequestMemory(dir, () => 5);

    expect(await memory.recentlyDenied("aaa")).toBe(false);
    await memory.remember("aaa");
    expect(await memory.recentlyDenied("aaa")).toBe(true);
  });

  it("Given an entry of the first version (no reason, could be an expired request), When asked, Then it does not block", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-denied-"));
    writeFileSync(deniedRequestsPath(dir), JSON.stringify([{ fingerprint: "aaa", at: 1 }]));
    const memory = createDeniedRequestMemory(dir, () => 5);

    expect(await memory.recentlyDenied("aaa")).toBe(false);
  });
});
