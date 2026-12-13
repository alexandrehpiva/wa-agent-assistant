import { type Subject, SubjectState } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { notFound } from "./errors.js";

export interface FollowedSubject {
  subject: Subject;
  /** The tombstone id that was followed; null when the subject is not a tombstone. */
  redirectedFrom: string | null;
}

/** More hops than this cannot happen (S-05 keeps tombstones one hop from a live subject); it only stops a corrupt loop. */
const MAX_HOPS = 5;

/** S-17: a tombstone id is followed to the final destination. */
export async function followTombstone(data: OrganizeData, subjectId: string): Promise<FollowedSubject> {
  let subject = await data.subjects.get(subjectId);
  if (subject === null) throw notFound("subject", subjectId);
  let redirectedFrom: string | null = null;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (subject.state !== SubjectState.Merged || subject.mergedInto === null) break;
    const next: Subject | null = await data.subjects.get(subject.mergedInto);
    if (next === null) break;
    redirectedFrom ??= subjectId;
    subject = next;
  }
  return { subject, redirectedFrom };
}
