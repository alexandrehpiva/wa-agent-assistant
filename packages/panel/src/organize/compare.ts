import type { CompareResponse } from "@wa-agent/contracts";
import { LIMITS, type Subject } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { overlapAndGap } from "./activity.js";
import { requireSubject } from "./load.js";

async function sideOf(data: OrganizeData, subject: Subject) {
  const stats = await data.events.stats(subject.id);
  return {
    stats,
    side: {
      id: subject.id,
      title: subject.title,
      status: subject.status,
      groupId: subject.groupId,
      state: subject.state,
      locked: subject.locked,
      sessions: subject.sessions.map((session) => session.code),
      eventCountsByKind: stats.byKind as Record<string, number>,
      pendingOpen: stats.pendingOpen,
      firstActivityAt: stats.firstActivityAt,
      lastActivityAt: subject.lastActivityAt,
    },
  };
}

const SOURCE_SCAN_LIMIT = 5000;

/** `wa_panel_compare`: the signals of two subjects side by side. No verdict: the caller decides what they mean. */
export async function compareSubjects(
  data: OrganizeData,
  idA: string,
  idB: string,
): Promise<CompareResponse> {
  const [subjectA, subjectB] = await Promise.all([requireSubject(data, idA), requireSubject(data, idB)]);
  const [a, b] = await Promise.all([sideOf(data, subjectA), sideOf(data, subjectB)]);
  const codesA = a.side.sessions;
  const codesB = b.side.sessions;
  const [messagesA, messagesB] = await Promise.all([
    data.events.sourceMessageIds(subjectA.id, SOURCE_SCAN_LIMIT),
    data.events.sourceMessageIds(subjectB.id, SOURCE_SCAN_LIMIT),
  ]);
  const inB = new Set(messagesB);
  const period = (side: typeof a) => ({
    first: side.side.firstActivityAt ?? side.side.lastActivityAt,
    last: side.side.lastActivityAt,
  });
  return {
    a: a.side,
    b: b.side,
    shared: {
      sessions: codesA.filter((code) => codesB.includes(code)),
      sessionsOnlyA: codesA.filter((code) => !codesB.includes(code)),
      sessionsOnlyB: codesB.filter((code) => !codesA.includes(code)),
      ...overlapAndGap(period(a), period(b)),
      sharedSourceMessageIds: messagesA.filter((id) => inB.has(id)).slice(0, LIMITS.compareSharedMessages),
    },
  };
}
