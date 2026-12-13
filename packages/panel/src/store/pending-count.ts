import type { Collections } from "./collections.js";

/** Number of open pending items of a subject, counted from the events. */
export function countOpenPendings(collections: Collections, subjectId: string): Promise<number> {
  return collections.events.countDocuments({ subjectId, "pending.status": "open" });
}

/** Rewrites the cached `openPendingCount` of a subject from the events. A missing subject is ignored. */
export async function recountSubject(
  collections: Collections,
  subjectId: string | null,
  now: number,
): Promise<void> {
  if (subjectId === null) return;
  const count = await countOpenPendings(collections, subjectId);
  await collections.subjects.updateOne(
    { _id: subjectId },
    { $set: { openPendingCount: count, updatedAt: now } },
  );
}
