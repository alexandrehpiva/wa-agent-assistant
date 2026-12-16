import type { SubjectDetail } from "@wa-agent/contracts";
import { NO_SUBJECT, type Subject, SubjectState } from "../contracts/domain.js";
import { subjectDetail } from "../organize/detail.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

export interface SubjectsListQuery {
  state?: SubjectState;
  /** A folder id, or `none` for subjects outside any folder. */
  groupId?: string;
  /** Adds tombstones to the default `open` and `closed`. */
  includeRedirects?: boolean;
  limit: number;
}

/** The default lists show only open and closed subjects; tombstones come with `includeRedirects`, archived only by state. */
export function listSubjects(context: ActionContext, query: SubjectsListQuery): Promise<Subject[]> {
  const states =
    query.state !== undefined
      ? [query.state]
      : query.includeRedirects === true
        ? [SubjectState.Open, SubjectState.Closed, SubjectState.Merged]
        : [SubjectState.Open, SubjectState.Closed];
  return context.organize.read.subjects.list({
    states,
    ...(query.groupId === undefined ? {} : { groupId: query.groupId === NO_SUBJECT ? null : query.groupId }),
    limit: query.limit,
  });
}

export async function getSubject(context: ActionContext, id: string): Promise<Subject> {
  const subject = await context.organize.read.subjects.get(id);
  if (subject === null) throw notFound("subject", id);
  return subject;
}

export function getSubjectDetail(context: ActionContext, id: string): Promise<SubjectDetail> {
  return subjectDetail(context.organize.read, id);
}
