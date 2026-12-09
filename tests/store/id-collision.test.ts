import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO, ME, msg } from "./fixtures.js";

let store: SqliteStore | undefined;
afterEach(() => store?.close());

const NOW = 1_800_000_000_000;

function open(conflicts: { kind: string; chatJid: string; id: string }[] = []): SqliteStore {
  store = new SqliteStore(":memory:", { now: () => NOW, onIdConflict: (event) => conflicts.push(event) });
  return store;
}

describe("message id collision (M2)", () => {
  it("given a stored message, when another sender reuses its id in the same chat, then the original is kept and a conflict is reported", () => {
    const conflicts: { kind: string; chatJid: string; id: string }[] = [];
    const s = open(conflicts);
    s.upsertMessages([
      msg({ id: "M1", chatJid: ANA, senderJid: ANA, text: "legit approval", timestamp: 1_000 }),
    ]);

    const stored = s.upsertMessages([
      msg({ id: "M1", chatJid: ANA, senderJid: BRUNO, text: "forged text", timestamp: 9_999 }),
    ]);

    expect(s.getMessage(ANA, "M1")).toMatchObject({
      text: "legit approval",
      senderJid: ANA,
      timestamp: 1_000,
    });
    expect(stored).toEqual([]);
    expect(conflicts).toEqual([{ kind: "message", chatJid: ANA, id: "M1" }]);
  });

  it("given my own message, when a third party reuses its id, then it stays mine (fromMe) with the original text", () => {
    const s = open();
    s.upsertMessages([msg({ id: "M2", senderJid: ME, fromMe: true, text: "mine" })]);
    s.upsertMessages([msg({ id: "M2", senderJid: ANA, fromMe: false, text: "forged" })]);
    expect(s.getMessage(ANA, "M2")).toMatchObject({ fromMe: true, text: "mine", senderJid: ME });
  });

  it("given the same sender and fromMe, when the same id arrives again, then it still updates (idempotent re-delivery)", () => {
    const s = open();
    s.upsertMessages([msg({ id: "M3", text: "v1", timestamp: 1_000 })]);
    const again = s.upsertMessages([msg({ id: "M3", text: "v1", timestamp: 1_000, starred: true })]);
    expect(again).toHaveLength(1);
    expect(s.getMessage(ANA, "M3")?.starred).toBe(true);
  });

  it("given a stored message without a known sender, when the sender becomes known, then it is filled in", () => {
    const s = open();
    s.upsertMessages([msg({ id: "M4", senderJid: null })]);
    s.upsertMessages([msg({ id: "M4", senderJid: ANA })]);
    expect(s.getMessage(ANA, "M4")?.senderJid).toBe(ANA);
  });

  it("given a batch with one colliding message, when upserting, then the others are stored and only they are returned", () => {
    const s = open();
    s.upsertMessages([msg({ id: "M5", senderJid: ANA, text: "orig" })]);
    const stored = s.upsertMessages([
      msg({ id: "M5", senderJid: BRUNO, text: "forged" }),
      msg({ id: "M6", senderJid: ANA, text: "fresh" }),
    ]);
    expect(stored.map((m) => m.id)).toEqual(["M6"]);
  });
});

describe("raw message id collision (M2)", () => {
  const owner = (senderJid: string | null, fromMe = false) => ({ senderJid, fromMe });

  it("given a stored original, when another sender reuses the id, then the bytes stay and putRaw reports the conflict", () => {
    const conflicts: { kind: string; chatJid: string; id: string }[] = [];
    const s = open(conflicts);
    expect(s.putRaw(ANA, "R1", new Uint8Array([1]), NOW, owner(ANA))).toBe(true);
    expect(s.putRaw(ANA, "R1", new Uint8Array([2]), NOW, owner(BRUNO))).toBe(false);
    expect(s.getRaw(ANA, "R1")).toEqual(new Uint8Array([1]));
    expect(conflicts).toEqual([{ kind: "raw", chatJid: ANA, id: "R1" }]);
  });

  it("given the same owner, when putting again, then the latest bytes win", () => {
    const s = open();
    s.putRaw(ANA, "R2", new Uint8Array([1]), NOW, owner(ANA));
    expect(s.putRaw(ANA, "R2", new Uint8Array([2]), NOW, owner(ANA))).toBe(true);
    expect(s.getRaw(ANA, "R2")).toEqual(new Uint8Array([2]));
  });

  it("given an original stored without owner (legacy rows or callers), when putting with owner, then it is allowed", () => {
    const s = open();
    s.putRaw(ANA, "R3", new Uint8Array([1]), NOW);
    expect(s.putRaw(ANA, "R3", new Uint8Array([2]), NOW, owner(ANA))).toBe(true);
    expect(s.getRaw(ANA, "R3")).toEqual(new Uint8Array([2]));
  });

  it("given an own original, when a third party reuses the id, then fromMe mismatch blocks the overwrite", () => {
    const s = open();
    s.putRaw(ANA, "R4", new Uint8Array([1]), NOW, owner(ME, true));
    expect(s.putRaw(ANA, "R4", new Uint8Array([9]), NOW, owner(ANA, false))).toBe(false);
    expect(s.getRaw(ANA, "R4")).toEqual(new Uint8Array([1]));
  });
});
