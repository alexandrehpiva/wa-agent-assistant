import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RAW_RETENTION_DAYS, SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO, msg } from "./fixtures.js";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-store-raw-"));
  path = join(dir, "db.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const open = (rawRetentionDays?: number) => new SqliteStore(path, { now: () => NOW, rawRetentionDays });

describe("raw messages", () => {
  it("given raw bytes, when the store is closed and reopened, then they round trip unchanged", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const first = open();
    first.putRaw(ANA, "M1", bytes, NOW - DAY);
    first.close();
    const second = open();
    expect(second.getRaw(ANA, "M1")).toEqual(bytes);
    expect(second.getRaw(ANA, "missing")).toBeNull();
    expect(second.getRaw(BRUNO, "M1")).toBeNull();
    second.close();
  });

  it("given the same chat+id, when put twice, then the latest bytes win (idempotent)", () => {
    const store = open();
    store.putRaw(ANA, "M1", new Uint8Array([1]), NOW);
    store.putRaw(ANA, "M1", new Uint8Array([2]), NOW);
    expect(store.getRaw(ANA, "M1")).toEqual(new Uint8Array([2]));
    store.close();
  });

  it("given a message older than the retention window, when putting, then it is not stored", () => {
    const store = open();
    store.putRaw(ANA, "OLD", new Uint8Array([1]), NOW - (RAW_RETENTION_DAYS + 1) * DAY);
    store.putRaw(ANA, "EDGE", new Uint8Array([1]), NOW - (RAW_RETENTION_DAYS - 1) * DAY);
    expect(store.getRaw(ANA, "OLD")).toBeNull();
    expect(store.getRaw(ANA, "EDGE")).not.toBeNull();
    store.close();
  });

  it("given raws that fall out of the window, when pruning (manually and on startup), then only expired ones go", () => {
    const store = open(30);
    store.putRaw(ANA, "KEEP", new Uint8Array([1]), NOW - 10 * DAY);
    store.putRaw(ANA, "SOON", new Uint8Array([1]), NOW - 29 * DAY);
    expect(store.pruneRaw(NOW)).toBe(0);
    expect(store.pruneRaw(NOW + 5 * DAY)).toBe(1); // SOON agora tem 34 dias
    expect(store.getRaw(ANA, "SOON")).toBeNull();
    expect(store.getRaw(ANA, "KEEP")).not.toBeNull();
    store.close();

    const later = new SqliteStore(path, { now: () => NOW + 40 * DAY });
    expect(later.getRaw(ANA, "KEEP")).toBeNull(); // podado na abertura
    later.close();
  });

  it("given a stored raw, when deleting, then it is gone", () => {
    const store = open();
    store.putRaw(ANA, "M1", new Uint8Array([1]), NOW);
    store.deleteRaw(ANA, "M1");
    expect(store.getRaw(ANA, "M1")).toBeNull();
    store.close();
  });
});

describe("history flag", () => {
  it("given history and live messages, when reopening the store, then excludeHistory still filters durably", () => {
    const first = open();
    first.upsertMessages([msg({ id: "H1" }), msg({ id: "H2" })], { history: true });
    first.upsertMessages([msg({ id: "L1" })]);
    first.close();
    const second = open();
    const live = second.queryMessages({ sinceSeq: 0, excludeHistory: true, order: "asc", limit: 10 });
    expect(live.map((m) => m.id)).toEqual(["L1"]);
    const all = second.queryMessages({ sinceSeq: 0, order: "asc", limit: 10 });
    expect(all.map((m) => m.id)).toEqual(["H1", "H2", "L1"]);
    second.close();
  });

  it("given a history message, when it is upserted again as live, then it keeps its history mark", () => {
    const store = open();
    store.upsertMessages([msg({ id: "H1" })], { history: true });
    store.upsertMessages([msg({ id: "H1", text: "again" })]);
    expect(store.queryMessages({ sinceSeq: 0, excludeHistory: true, limit: 10 })).toEqual([]);
    store.close();
  });
});
