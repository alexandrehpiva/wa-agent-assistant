import type { BatchResponse } from "@wa-agent/contracts";
import type { OrganizeData } from "../contracts/organize.js";
import type { Touched } from "./types.js";

/**
 * The counts of what a batch touched after its last step, recomputed from the stored events and subjects (S-10): ids
 * and numbers only, so titles are never echoed.
 */
export async function totalsOf(
  data: OrganizeData,
  touched: Touched,
  show: (id: string) => string,
): Promise<BatchResponse["totals"]> {
  const subjects = await data.subjects.getMany([...new Set(touched.subjectIds)]);
  const byId = new Map(subjects.map((subject) => [subject.id, subject]));
  const subjectTotals: BatchResponse["totals"]["subjects"] = [];
  for (const id of new Set(touched.subjectIds)) {
    const subject = byId.get(id);
    if (subject === undefined) continue;
    subjectTotals.push({
      id: show(subject.id),
      eventCount: await data.events.countBySubject(subject.id),
      openPendingCount: subject.openPendingCount,
      state: subject.state,
      groupId: subject.groupId === null ? null : show(subject.groupId),
      mergedInto: subject.mergedInto === null ? null : show(subject.mergedInto),
    });
  }
  const groupTotals: BatchResponse["totals"]["groups"] = [];
  for (const id of new Set(touched.groupIds)) {
    groupTotals.push({ id: show(id), subjectCount: await data.groups.liveSubjectCount(id) });
  }
  return { subjects: subjectTotals, groups: groupTotals };
}
