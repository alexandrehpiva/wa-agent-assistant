import type { SimilarResponse } from "@wa-agent/contracts";
import { PANEL_SIMILAR_LIMIT, PANEL_SIMILAR_MIN_TITLE_OVERLAP } from "@wa-agent/contracts";
import { type Subject, SubjectState } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { overlapAndGap } from "./activity.js";
import { requireSubject } from "./load.js";
import { jaccard, titleTokens } from "./tokens.js";

/** Live subjects the search looks at. */
const CANDIDATE_SCAN_LIMIT = 1000;

export type SimilarQuery =
  | { subjectId: string; limit?: number | undefined }
  | { text: string; limit?: number | undefined };

interface Scored {
  subject: Subject;
  overlap: number;
  shared: string[];
}

/**
 * `wa_panel_find_similar`: structural signals only (title token overlap, shared sessions, activity overlap and gap), no
 * score and no verdict. A candidate needs a title overlap of at least 0.3 or a shared session. Order: overlap, then
 * the number of shared sessions, then recency. With `text` only the title signal is computed.
 */
export async function findSimilar(data: OrganizeData, query: SimilarQuery): Promise<SimilarResponse> {
  const limit = query.limit ?? PANEL_SIMILAR_LIMIT.default;
  const reference = "subjectId" in query ? await requireSubject(data, query.subjectId) : null;
  const tokens = titleTokens(reference === null ? (query as { text: string }).text : reference.title);
  const referenceCodes = new Set(reference?.sessions.map((session) => session.code) ?? []);

  const live = await data.subjects.list({
    states: [SubjectState.Open, SubjectState.Closed],
    limit: CANDIDATE_SCAN_LIMIT,
  });
  const scored: Scored[] = [];
  for (const subject of live) {
    if (reference !== null && subject.id === reference.id) continue;
    const overlap = jaccard(tokens, titleTokens(subject.title));
    const shared = subject.sessions.map((session) => session.code).filter((code) => referenceCodes.has(code));
    if (overlap >= PANEL_SIMILAR_MIN_TITLE_OVERLAP || shared.length > 0)
      scored.push({ subject, overlap, shared });
  }
  scored.sort(
    (x, y) =>
      y.overlap - x.overlap ||
      y.shared.length - x.shared.length ||
      y.subject.lastActivityAt - x.subject.lastActivityAt,
  );

  const referenceStats = reference === null ? null : await data.events.stats(reference.id);
  const candidates = await Promise.all(
    scored.slice(0, limit).map(async ({ subject, overlap, shared }) => {
      if (reference === null || referenceStats === null) {
        return { subjectId: subject.id, title: subject.title, signals: { titleTokenOverlap: overlap } };
      }
      const stats = await data.events.stats(subject.id);
      const period = overlapAndGap(
        { first: referenceStats.firstActivityAt ?? reference.lastActivityAt, last: reference.lastActivityAt },
        { first: stats.firstActivityAt ?? subject.lastActivityAt, last: subject.lastActivityAt },
      );
      return {
        subjectId: subject.id,
        title: subject.title,
        signals: { titleTokenOverlap: overlap, sharedSessions: shared, ...period },
      };
    }),
  );
  return { candidates };
}
