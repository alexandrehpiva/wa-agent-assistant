import { describe, expect, it } from "vitest";
import type { NoteState } from "../../src/inbox/read-monitor.js";
import { bodyKey, ownerMessagesKey, RelayDedup } from "../../src/inbox/relay-dedup.js";

function fixture() {
  let now = 1_000_000;
  const states = new Map<string, NoteState>();
  const dedup = new RelayDedup({
    now: () => now,
    ttlMs: () => 24 * 3_600_000,
    state: (_session, noteId) => states.get(noteId) ?? "gone",
  });
  return {
    dedup,
    states,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("relay idempotency", () => {
  it("Given a note left for an owner message, when the same message goes to the same session again, then the first note is returned", () => {
    const { dedup, states } = fixture();
    dedup.remember("SESS-A", ownerMessagesKey(["M1"]), "note-1");
    states.set("note-1", "pending");
    expect(dedup.find("sess-a", ownerMessagesKey(["M1"]))?.noteId).toBe("note-1");
  });

  it("Given the same ids in another order, when looked up, then the key is the same", () => {
    expect(ownerMessagesKey(["B", "A", "A"])).toBe(ownerMessagesKey(["A", "B"]));
  });

  it("Given another session or another message, when looked up, then nothing is found", () => {
    const { dedup, states } = fixture();
    dedup.remember("sess-a", ownerMessagesKey(["M1"]), "note-1");
    states.set("note-1", "done");
    expect(dedup.find("sess-b", ownerMessagesKey(["M1"]))).toBeNull();
    expect(dedup.find("sess-a", ownerMessagesKey(["M2"]))).toBeNull();
  });

  it("Given the first note was rejected or is gone, when looked up, then a new note is allowed", () => {
    const { dedup, states } = fixture();
    dedup.remember("sess-a", ownerMessagesKey(["M1"]), "note-1");
    states.set("note-1", "rejected");
    expect(dedup.find("sess-a", ownerMessagesKey(["M1"]))).toBeNull();
  });

  it("Given the validity passed, when looked up, then a new note is allowed", () => {
    const { dedup, states, advance } = fixture();
    dedup.remember("sess-a", bodyKey("text"), "note-1");
    states.set("note-1", "done");
    advance(24 * 3_600_000 + 1);
    expect(dedup.find("sess-a", bodyKey("text"))).toBeNull();
  });

  it("Given the same body with other spacing, when hashed, then the key is the same", () => {
    expect(bodyKey("a  b\n c")).toBe(bodyKey("a b c"));
  });
});
