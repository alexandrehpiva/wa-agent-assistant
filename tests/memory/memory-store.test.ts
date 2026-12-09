import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { ARCHIVE_RETENTION_MS } from "../../src/memory/index.js";
import { createMemoryFixture, type MemoryFixture } from "./helpers.js";

let fx: MemoryFixture;
afterEach(() => fx?.dispose());

const owner = { source: "owner_cli" } as const;

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof WaError ? error.code : "other";
  }
  return undefined;
}

describe("SqliteMemoryStore history and revert", () => {
  it("given an entry edited twice, when listing the history, then each version keeps its body and author", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "Coffee", body: "v1 text" }, owner);
    fx.clock.advance(1000);
    fx.store.update(entry.id, { body: "v2 text" }, { source: "assistant", runId: "run-1" });
    fx.store.update(entry.id, { body: "v3 text" }, owner);

    const history = fx.store.history(entry.id);

    expect(history.map((h) => [h.version, h.body, h.by])).toEqual([
      [1, "v1 text", "owner_cli"],
      [2, "v2 text", "assistant"],
      [3, "v3 text", "owner_cli"],
    ]);
    expect(fx.store.get(entry.id)?.version).toBe(3);
  });

  it("given a revert to version 1, when reverting, then the body equals v1 and the history gets a new version", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "Coffee", body: "original" }, owner);
    fx.store.update(entry.id, { body: "changed" }, owner);

    const reverted = fx.store.revert(entry.id, 1, owner);

    expect(reverted.body).toBe("original");
    expect(reverted.version).toBe(3);
    const history = fx.store.history(entry.id);
    expect(history).toHaveLength(3);
    expect(history[2]?.body).toBe("original");
    expect(history[1]?.body).toBe("changed");
  });

  it("given an unknown version, when reverting, then NOT_FOUND and nothing changes", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "T", body: "b" }, owner);

    expect(codeOf(() => fx.store.revert(entry.id, 9, owner))).toBe("NOT_FOUND");
    expect(fx.store.get(entry.id)?.version).toBe(1);
  });

  it("given only tags or pin change, when updating, then no new content version is written", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "T", body: "b" }, owner);

    const updated = fx.store.update(entry.id, { pinned: true, tags: ["A", "a", " b "] }, owner);

    expect(updated.version).toBe(1);
    expect(updated.pinned).toBe(true);
    expect(updated.tags).toEqual(["a", "b"]);
    expect(fx.store.history(entry.id)).toHaveLength(1);
  });
});

describe("SqliteMemoryStore archive and purge", () => {
  it("given an archived entry, when listing or searching, then it is hidden but kept for 30 days and then purged", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "Old", body: "findable zebra" }, owner);

    fx.store.archive(entry.id, owner);
    fx.store.archive(entry.id, owner);

    expect(fx.store.list()).toEqual([]);
    expect(fx.store.search("zebra", 5)).toEqual([]);
    expect(fx.store.list({ status: "archived" }).map((e) => e.id)).toEqual([entry.id]);
    fx.clock.advance(ARCHIVE_RETENTION_MS - 1);
    expect(fx.store.purgeArchived()).toBe(0);
    fx.clock.advance(1);
    expect(fx.store.purgeArchived()).toBe(1);
    expect(fx.store.get(entry.id)).toBeNull();
    expect(fx.store.history(entry.id)).toEqual([]);
  });

  it("given an archived entry, when updating or reverting, then it is refused", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "T", body: "b" }, owner);
    fx.store.archive(entry.id, owner);

    expect(codeOf(() => fx.store.update(entry.id, { body: "x" }, owner))).toBe("NOT_FOUND");
    expect(codeOf(() => fx.store.revert(entry.id, 1, owner))).toBe("NOT_FOUND");
  });
});

describe("SqliteMemoryStore search", () => {
  it("given an entry with accents, when searching without them (and in other case), then it is found", () => {
    fx = createMemoryFixture();
    fx.store.add({ title: "Café da manhã", body: "Prefere pão de açúcar às 7h" }, owner);
    fx.store.add({ title: "Other", body: "nothing relevant" }, owner);

    expect(fx.store.search("CAFE", 5).map((e) => e.title)).toEqual(["Café da manhã"]);
    expect(fx.store.search("acucar pao", 5)).toHaveLength(1);
    expect(fx.store.search("açúcar", 5)).toHaveLength(1);
    expect(fx.store.search("caf", 5)).toHaveLength(1);
  });

  it("given an updated body, when searching, then the index follows the change", () => {
    fx = createMemoryFixture();
    const entry = fx.store.add({ title: "T", body: "alpha" }, owner);
    fx.store.update(entry.id, { body: "bravo" }, owner);

    expect(fx.store.search("alpha", 5)).toEqual([]);
    expect(fx.store.search("bravo", 5)).toHaveLength(1);
  });

  it("given FTS operators and quotes in the query, when searching, then they are inert and do not throw", () => {
    fx = createMemoryFixture();
    fx.store.add({ title: "T", body: "alpha beta" }, owner);

    expect(fx.store.search('alpha" OR (', 5)).toEqual([]);
    expect(fx.store.search("alpha OR NOT beta", 5)).toEqual([]);
    expect(fx.store.search("   ", 5)).toEqual([]);
    expect(fx.store.search("alpha beta", 5)).toHaveLength(1);
  });
});

describe("SqliteMemoryStore limits and listing", () => {
  it("given 500 active entries, when adding another, then it is refused and archiving frees a slot", () => {
    fx = createMemoryFixture();
    const ids: string[] = [];
    for (let i = 0; i < 500; i++) ids.push(fx.store.add({ title: `T${i}`, body: `b${i}` }, owner).id);

    expect(codeOf(() => fx.store.add({ title: "extra", body: "x" }, owner))).toBe("INVALID_INPUT");
    fx.store.archive(ids[0] as string, owner);
    expect(fx.store.add({ title: "extra", body: "x" }, owner).title).toBe("extra");
  });

  it("given a body of 2001 characters, when adding or updating, then it is refused; 2000 is accepted", () => {
    fx = createMemoryFixture();

    const ok = fx.store.add({ title: "T", body: "x".repeat(2000) }, owner);

    expect(codeOf(() => fx.store.add({ title: "T", body: "x".repeat(2001) }, owner))).toBe("INVALID_INPUT");
    expect(codeOf(() => fx.store.update(ok.id, { body: "y".repeat(2001) }, owner))).toBe("INVALID_INPUT");
    expect(fx.store.get(ok.id)?.body).toHaveLength(2000);
  });

  it("given empty title or body, when adding, then INVALID_INPUT", () => {
    fx = createMemoryFixture();

    expect(codeOf(() => fx.store.add({ title: "  ", body: "b" }, owner))).toBe("INVALID_INPUT");
    expect(codeOf(() => fx.store.add({ title: "t", body: "" }, owner))).toBe("INVALID_INPUT");
  });

  it("given pinned, tagged and untagged entries, when listing, then pinned come first and the tag filter is exact", () => {
    fx = createMemoryFixture();
    const a = fx.store.add({ title: "A", body: "a", tags: ["food"] }, owner);
    fx.clock.advance(10);
    const b = fx.store.add({ title: "B", body: "b", tags: ["foods"], pinned: true }, owner);
    fx.clock.advance(10);
    const c = fx.store.add({ title: "C", body: "c" }, owner);

    expect(fx.store.list().map((e) => e.id)).toEqual([b.id, c.id, a.id]);
    expect(fx.store.list({ tag: "food" }).map((e) => e.id)).toEqual([a.id]);
    expect(fx.store.list({ limit: 1 })).toHaveLength(1);
  });

  it("given entries created by an unverified run, when read back, then the flag and source persist", () => {
    fx = createMemoryFixture();

    const entry = fx.store.add(
      { title: "T", body: "b" },
      { source: "assistant", runId: "r1", unverified: true },
    );

    expect(fx.store.get(entry.id)).toMatchObject({ unverified: true, source: "assistant", status: "active" });
  });

  it("given a failing import, when one entry is invalid, then nothing is imported", () => {
    fx = createMemoryFixture();

    const code = codeOf(() =>
      fx.store.importMany(
        [
          { title: "ok", body: "b" },
          { title: "bad", body: "" },
        ],
        { source: "import" },
      ),
    );

    expect(code).toBe("INVALID_INPUT");
    expect(fx.store.list()).toEqual([]);
  });
});
