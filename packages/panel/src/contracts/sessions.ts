import type { SessionRef } from "./domain.js";

/** Merges sessions by code. A non-null name replaces a null one; an existing name is kept. */
export function mergeSessions(current: SessionRef[], added: SessionRef[]): SessionRef[] {
  const merged = current.map((session) => ({ ...session }));
  for (const session of added) {
    const existing = merged.find((candidate) => candidate.code === session.code);
    if (existing === undefined) merged.push({ ...session });
    else if (existing.name === null && session.name !== null) existing.name = session.name;
  }
  return merged;
}
