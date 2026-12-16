import type { SubjectDetail } from "@wa-agent/contracts";
import { SubjectState } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { requireSubject } from "./load.js";

/** `wa_panel_subject_get`. Called on a tombstone it describes the tombstone itself (the caller follows `mergedInto`). */
export async function subjectDetail(data: OrganizeData, id: string): Promise<SubjectDetail> {
  const subject = await requireSubject(data, id);
  const [group, stats, tombstones] = await Promise.all([
    subject.groupId === null ? null : data.groups.get(subject.groupId),
    data.events.stats(subject.id),
    subject.state === SubjectState.Merged ? [] : data.subjects.tombstonesOf(subject.id),
  ]);
  return {
    subject,
    group:
      group === null
        ? null
        : {
            id: group.id,
            title: group.title,
            createdBy: group.createdBy,
            ...(group.titleBy === undefined ? {} : { titleBy: group.titleBy }),
          },
    sessions: subject.sessions,
    eventCounts: {
      byKind: stats.byKind as Record<string, number>,
      total: stats.total,
      pendingOpen: stats.pendingOpen,
      pendingDone: stats.pendingDone,
    },
    firstActivityAt: stats.firstActivityAt,
    lastActivityAt: subject.lastActivityAt,
    tombstones: tombstones.map((tombstone) => tombstone.id),
    version: subject.version,
    locked: subject.locked,
  };
}
