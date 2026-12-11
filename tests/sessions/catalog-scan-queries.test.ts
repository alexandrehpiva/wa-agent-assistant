import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemorySessionArchiveStore } from "../../src/sessions/index-store.js";
import { FakeSessionsDir } from "../helpers/fake-sessions-dir.js";
import { makeService } from "./fixtures.js";

const SESSIONS = 40;

let fake: FakeSessionsDir;
beforeEach(async () => {
  fake = await FakeSessionsDir.create();
});
afterEach(async () => {
  await fake.cleanup();
});

/** Archive store that counts how the catalog asks it, to prove a scan does not query once per transcript. */
class CountingArchive extends MemorySessionArchiveStore {
  hasCalls = 0;
  allCalls = 0;
  override has(sessionId: string): boolean {
    this.hasCalls++;
    return super.has(sessionId);
  }
  override all() {
    this.allCalls++;
    return super.all();
  }
}

async function seed(): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < SESSIONS; i++) {
    const { sessionId } = await fake.addSession({
      cwd: `/work/project-${i % 4}`,
      turns: [{ role: "user", text: `prompt ${i}` }],
    });
    ids.push(sessionId);
  }
  return ids;
}

describe("session scan: database reads per scan", () => {
  it("Given many transcripts, When the list is built, Then the assistant's session ids are read once per scan, not once per transcript", async () => {
    const ids = await seed();
    let idReads = 0;
    const { service } = makeService(fake, {
      assistantSessionIds: () => {
        idReads++;
        return [ids[0] as string];
      },
    });

    await service.list({ limit: 100 });
    const firstScan = idReads;
    await service.list({ limit: 100 });

    // A scan classifies every transcript. Reading the ids per transcript would be 40 reads (the old behavior).
    expect(firstScan).toBeLessThanOrEqual(2);
    expect(idReads - firstScan).toBeLessThanOrEqual(2);
  });

  it("Given many transcripts and one archived session, When the list is built, Then archived ones are read in one query and still hidden", async () => {
    const ids = await seed();
    const archive = new CountingArchive();
    archive.add(ids[3] as string, "archived", 1);
    const { service } = makeService(fake, { archive });

    const list = await service.list({ limit: 100 });

    expect(list).toHaveLength(SESSIONS - 1);
    expect(list.map((s) => s.sessionId)).not.toContain(ids[3]);
    expect(archive.hasCalls).toBeLessThanOrEqual(2);
    expect(archive.allCalls).toBeGreaterThan(0);
  });

  it("Given the assistant's own main session, When the list is built, Then it stays hidden (same result as before)", async () => {
    const ids = await seed();
    const { service } = makeService(fake, {
      assistantSessionIds: () => [ids[5] as string, ids[6] as string],
    });

    const list = await service.list({ limit: 100 });

    expect(list).toHaveLength(SESSIONS - 2);
    expect(list.map((s) => s.sessionId)).not.toContain(ids[5]);
    expect(list.map((s) => s.sessionId)).not.toContain(ids[6]);
  });
});
