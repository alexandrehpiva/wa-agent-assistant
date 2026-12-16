export interface ActivityPeriod {
  first: number;
  last: number;
}

/** Milliseconds the two periods overlap (0 when disjoint) and the gap between them (0 when they overlap or touch). */
export function overlapAndGap(
  a: ActivityPeriod,
  b: ActivityPeriod,
): { activityOverlapMs: number; gapMs: number } {
  const overlap = Math.min(a.last, b.last) - Math.max(a.first, b.first);
  if (overlap >= 0) return { activityOverlapMs: overlap, gapMs: 0 };
  return { activityOverlapMs: 0, gapMs: -overlap };
}
