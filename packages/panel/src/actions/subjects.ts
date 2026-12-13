import type { Subject, SubjectState } from "../contracts/domain.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

export function listSubjects(
  context: ActionContext,
  query: { state?: SubjectState; limit: number },
): Promise<Subject[]> {
  return context.repos.subjects.list(query);
}

export async function getSubject(context: ActionContext, id: string): Promise<Subject> {
  const subject = await context.repos.subjects.get(id);
  if (subject === null) throw notFound("subject", id);
  return subject;
}

/** Renames, closes or reopens a subject. */
export async function updateSubject(
  context: ActionContext,
  id: string,
  patch: { title?: string; state?: SubjectState },
): Promise<Subject> {
  await getSubject(context, id);
  const updated = await context.repos.subjects.update(id, patch);
  context.bus.publish({ type: "subject", subjectId: id });
  return updated;
}
