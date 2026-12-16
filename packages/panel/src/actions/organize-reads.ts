import type { ChangesToolInput, CompareResponse, SimilarResponse } from "@wa-agent/contracts";
import { PANEL_CHANGE_LIMIT } from "@wa-agent/contracts";
import type { ChangeView } from "../contracts/domain.js";
import { compareSubjects } from "../organize/compare.js";
import { findSimilar, type SimilarQuery } from "../organize/similar.js";
import type { ActionContext } from "./context.js";

export function compare(context: ActionContext, a: string, b: string): Promise<CompareResponse> {
  return compareSubjects(context.organize.read, a, b);
}

export function similar(context: ActionContext, query: SimilarQuery): Promise<SimilarResponse> {
  return findSimilar(context.organize.read, query);
}

/** What `GET /api/changes` takes: the filters of `wa_panel_changes` and `changeId` for one change by id. */
export type ChangesQuery = ChangesToolInput & { changeId?: string };

/** The history (`wa_panel_changes`): newest first, with `undone` flags. */
export function listChanges(context: ActionContext, query: ChangesQuery): Promise<ChangeView[]> {
  const { includeUndone, limit, ...filters } = query;
  return context.organize.read.changes.list({
    ...filters,
    limit: limit ?? PANEL_CHANGE_LIMIT.default,
    includeUndone: includeUndone ?? true,
  });
}
