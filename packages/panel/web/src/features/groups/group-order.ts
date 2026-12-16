import type { GroupView } from "../../api/types.js";

export type Direction = "up" | "down";

export interface OrderPatch {
  id: string;
  order: number;
}

const STEP = 100;
const ORDER_MAX = 1_000_000;

/** Lists sort by `order`, then by creation time (spec 1.1). */
export function sortGroups<T extends Pick<GroupView, "order" | "createdAt">>(groups: readonly T[]): T[] {
  return [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

/**
 * The `order` writes that move one folder a place up or down, or `null` when it is already at that edge. One write is
 * enough when there is a free number between the neighbours; otherwise (neighbours with the same or adjacent
 * numbers) the whole list is renumbered in steps of 100 and only the folders whose number changed are written.
 */
export function reorderPatches(
  sorted: readonly Pick<GroupView, "id" | "order">[],
  id: string,
  direction: Direction,
): OrderPatch[] | null {
  const from = sorted.findIndex((group) => group.id === id);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= sorted.length) return null;

  const neighbour = sorted[to];
  const beyond = sorted[direction === "up" ? from - 2 : from + 2];
  if (!neighbour) return null;
  const low = direction === "up" ? (beyond?.order ?? -1) : neighbour.order;
  const high =
    direction === "up"
      ? neighbour.order
      : (beyond?.order ?? Math.min(neighbour.order + 2 * STEP, ORDER_MAX + 1));
  const candidate = Math.floor((low + high) / 2);
  if (candidate > low && candidate < high && candidate >= 0 && candidate <= ORDER_MAX) {
    return [{ id, order: candidate }];
  }

  const moved = [...sorted];
  const [item] = moved.splice(from, 1);
  if (!item) return null;
  moved.splice(to, 0, item);
  return moved
    .map((group, index) => ({ id: group.id, order: index * STEP }))
    .filter((patch) => sorted.find((group) => group.id === patch.id)?.order !== patch.order);
}
