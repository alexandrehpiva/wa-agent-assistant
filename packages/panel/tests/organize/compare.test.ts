import { describe, expect, it } from "vitest";
import { LIMITS, SUBJECT_DEFAULTS, type Subject } from "../../src/contracts/domain.js";
import type { EventStats, OrganizeData } from "../../src/contracts/organize.js";
import { compareSubjects } from "../../src/organize/compare.js";

/**
 * The source message ids two subjects share (AC-O-36). The events store keeps one event per WhatsApp message (a unique
 * index), so on the real store two subjects never hold the same message; the signal is computed from the lists the
 * store gives, and this test feeds it lists that overlap to check the intersection, its order and its cap.
 */
function subjectOf(id: string): Subject {
  return {
    id,
    title: `Assunto ${id}`,
    status: "",
    state: "open",
    sessions: [],
    openPendingCount: 0,
    lastActivityAt: 500,
    createdAt: 1,
    updatedAt: 1,
    createdBy: "owner",
    ...SUBJECT_DEFAULTS,
  };
}

const STATS: EventStats = { byKind: {}, total: 0, pendingOpen: 0, pendingDone: 0, firstActivityAt: 100 };

function dataWith(sources: Record<string, string[]>): OrganizeData {
  return {
    subjects: { get: async (id: string) => subjectOf(id) },
    events: {
      stats: async () => STATS,
      sourceMessageIds: async (id: string) => sources[id] ?? [],
    },
  } as unknown as OrganizeData;
}

describe("shared source messages of two subjects (AC-O-36)", () => {
  it("Given lists that overlap, When compared, Then only the ids in both come back, in the order of the first subject", async () => {
    const result = await compareSubjects(
      dataWith({ a: ["m1", "m2", "m3", "m4"], b: ["m4", "m2", "m9"] }),
      "a",
      "b",
    );

    expect(result.shared.sharedSourceMessageIds).toEqual(["m2", "m4"]);
  });

  it("Given lists with nothing in common, When compared, Then the list is empty", async () => {
    const result = await compareSubjects(dataWith({ a: ["m1"], b: ["m2"] }), "a", "b");

    expect(result.shared.sharedSourceMessageIds).toEqual([]);
  });

  it("Given more shared ids than the cap, When compared, Then the answer is cut at the cap", async () => {
    const many = Array.from({ length: LIMITS.compareSharedMessages + 10 }, (_, i) => `m${i}`);

    const result = await compareSubjects(dataWith({ a: many, b: many }), "a", "b");

    expect(result.shared.sharedSourceMessageIds).toEqual(many.slice(0, LIMITS.compareSharedMessages));
  });
});
