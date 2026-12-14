/** The VAPID pair: made once on the first need, kept in a file only the owner can read, never rewritten. */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateVapidPair } from "../../src/push/transport.js";
import { createVapidKeyStore } from "../../src/push/vapid-file.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function path(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wa-panel-vapid-"));
  dirs.push(dir);
  return join(dir, "vapid.json");
}

describe("VAPID key file", () => {
  it("Given no file, When the keys are first needed, Then a real pair is made and the file is 0600", async () => {
    const file = await path();
    const store = createVapidKeyStore({
      path: file,
      subject: "mailto:x@example.com",
      generate: generateVapidPair,
    });

    const keys = await store.load();

    expect(keys.publicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
    expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(keys.subject).toBe("mailto:x@example.com");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("Given a file, When another server loads it, Then the same pair comes back and nothing is rewritten", async () => {
    const file = await path();
    const first = await createVapidKeyStore({ path: file, subject: "s", generate: generateVapidPair }).load();
    const before = await readFile(file, "utf8");

    const second = await createVapidKeyStore({
      path: file,
      subject: "s",
      generate: generateVapidPair,
    }).load();

    expect(second.publicKey).toBe(first.publicKey);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("Given two loads at once, Then only one pair is ever made", async () => {
    const file = await path();
    let made = 0;
    const store = createVapidKeyStore({
      path: file,
      subject: "s",
      generate: () => {
        made += 1;
        return generateVapidPair();
      },
    });
    const [a, b] = await Promise.all([store.load(), store.load()]);
    expect(a.publicKey).toBe(b.publicKey);
    expect(made).toBe(1);
  });

  it("Given a file with loose permissions, Then they are tightened to 0600", async () => {
    const file = await path();
    await writeFile(file, JSON.stringify(generateVapidPair()), { mode: 0o644 });
    await createVapidKeyStore({ path: file, subject: "s", generate: generateVapidPair }).load();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("Given a damaged file, Then it is an error and the file is not replaced", async () => {
    const file = await path();
    await writeFile(file, "not json");
    await expect(
      createVapidKeyStore({ path: file, subject: "s", generate: generateVapidPair }).load(),
    ).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("not json");
  });
});
