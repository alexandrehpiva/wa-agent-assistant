import type { GroupView, PanelGroupState } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { requireGroup } from "./load.js";

/** The folders with their number of live subjects, recounted from the subjects (S-10). */
export async function listGroups(data: OrganizeData, state: PanelGroupState): Promise<GroupView[]> {
  const [groups, counts] = await Promise.all([data.groups.list(state), data.groups.liveSubjectCounts()]);
  return groups.map((group) => ({ ...group, subjectCount: counts[group.id] ?? 0 }));
}

export async function groupView(data: OrganizeData, id: string): Promise<GroupView> {
  const group = await requireGroup(data, id);
  return { ...group, subjectCount: await data.groups.liveSubjectCount(id) };
}
