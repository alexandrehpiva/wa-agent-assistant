import { describe, expect, it } from "vitest";
import { reorderPatches, sortGroups } from "./group-order.js";

const list = (...orders: number[]) =>
  orders.map((order, index) => ({ id: `g${index}`, order, createdAt: index }));

describe("group order", () => {
  it("Given folders with equal order, When sorted, Then the older one comes first", () => {
    const sorted = sortGroups([
      { id: "b", order: 100, createdAt: 2 },
      { id: "a", order: 100, createdAt: 1 },
      { id: "c", order: 50, createdAt: 9 },
    ]);

    expect(sorted.map((group) => group.id)).toEqual(["c", "a", "b"]);
  });

  it("Given a gap between the neighbours, When a folder moves up, Then one write puts it in the middle of the gap", () => {
    expect(reorderPatches(list(100, 200, 300), "g2", "up")).toEqual([{ id: "g2", order: 150 }]);
    expect(reorderPatches(list(100, 200, 300), "g1", "up")).toEqual([{ id: "g1", order: 49 }]);
  });

  it("Given a gap, When a folder moves down, Then one write puts it between the next two", () => {
    expect(reorderPatches(list(100, 200, 300), "g0", "down")).toEqual([{ id: "g0", order: 250 }]);
    expect(reorderPatches(list(100, 200, 300), "g1", "down")).toEqual([{ id: "g1", order: 400 }]);
  });

  it("Given a folder at the edge, When it moves outward, Then there is nothing to write", () => {
    expect(reorderPatches(list(100, 200), "g0", "up")).toBeNull();
    expect(reorderPatches(list(100, 200), "g1", "down")).toBeNull();
    expect(reorderPatches(list(100, 200), "missing", "down")).toBeNull();
  });

  it("Given neighbours with no free number between them, When a folder moves, Then the list is renumbered and only changed folders are written", () => {
    const patches = reorderPatches(list(0, 1, 2), "g2", "up");

    expect(patches).toEqual([
      { id: "g2", order: 100 },
      { id: "g1", order: 200 },
    ]);
  });

  it("Given folders that share the same order, When one moves up, Then the renumbering makes the order unambiguous", () => {
    const patches = reorderPatches(list(100, 100, 100), "g2", "up") ?? [];
    const final = new Map(list(100, 100, 100).map((group) => [group.id, group.order]));
    for (const patch of patches) final.set(patch.id, patch.order);

    expect(final.get("g2") ?? 0).toBeLessThan(final.get("g1") ?? 0);
    expect(final.get("g1") ?? 0).toBeGreaterThan(final.get("g0") ?? 0);
  });
});
