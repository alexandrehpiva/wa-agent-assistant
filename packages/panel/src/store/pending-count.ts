import type { Collections } from "./collections.js";
import { normalizeSubjectVersion, type SessionOptions } from "./versioning.js";

/** Number of open pending items of a subject, counted from the events. */
export function countOpenPendings(
  collections: Collections,
  subjectId: string,
  options: SessionOptions = {},
): Promise<number> {
  return collections.events.countDocuments({ subjectId, "pending.status": "open" }, options);
}

/**
 * Rewrites the cached `openPendingCount` of a subject from the events. A change of the count is a write to the
 * subject, so `version` goes up; an unchanged count leaves the subject alone. A missing subject is ignored.
 */
export async function recountSubject(
  collections: Collections,
  subjectId: string | null,
  now: number,
  options: SessionOptions = {},
): Promise<void> {
  if (subjectId === null) return;
  const count = await countOpenPendings(collections, subjectId, options);
  await normalizeSubjectVersion(collections.subjects, subjectId, options);
  await collections.subjects.updateOne(
    { _id: subjectId, openPendingCount: { $ne: count } },
    { $set: { openPendingCount: count, updatedAt: now }, $inc: { version: 1 } },
    options,
  );
}
