import type { UndoBody, UndoDone, UndoPreview } from "@wa-agent/contracts";
import { OrganizeActor } from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeStore } from "../contracts/organize.js";
import { type UndoRequest, undoChanges } from "../organize/undo.js";
import type { UndoEnv } from "../organize/undo-ops.js";
import type { ActionContext } from "./context.js";
import { publishTouched } from "./notices.js";

/** A preview is no write: it needs no reason, and the aborted transaction keeps nothing it does. */
const PREVIEW_REASON = "preview";

function previewOf(store: OrganizeStore, env: UndoEnv, request: UndoRequest): Promise<UndoPreview> {
  return store.preview(async (data) => {
    try {
      await undoChanges(data, { ...env, reason: env.reason ?? PREVIEW_REASON }, request);
      return { ok: true, blockedBy: [] };
    } catch (error) {
      if (error instanceof ActionError && error.code === "undo_blocked") {
        return { ok: false, blockedBy: (error.details?.blockedBy as UndoPreview["blockedBy"]) ?? [] };
      }
      throw error;
    }
  });
}

/**
 * `POST /api/organize/undo` (`wa_panel_undo`): undoes a change, with what it forced, or a whole batch, all or nothing.
 * With `dryRun` it only says whether the undo would be refused for a later change that depends on it. The assistant
 * and sessions undo only what they wrote and give a reason; the owner undoes anything. An undo is not a step of the
 * hourly limit (S-09).
 */
export async function organizeUndo(
  context: ActionContext,
  body: UndoBody,
  actor: OrganizeActor,
): Promise<UndoDone | UndoPreview> {
  const request: UndoRequest = "changeId" in body ? { changeId: body.changeId } : { batchId: body.batchId };
  const env: UndoEnv = { actor, reason: body.reason ?? null, now: context.now };
  if (body.dryRun === true) return previewOf(context.organize, env, request);

  const done = await context.organize.transaction((data) => undoChanges(data, env, request));
  const first = done.undoChangeIds[0];
  const origin = done.batchId === null ? { changeId: first ?? "" } : { batchId: done.batchId };
  publishTouched(context, done.touched, done.movedEventIds, origin);
  return { undoChangeIds: done.undoChangeIds, revertedChangeIds: done.revertedChangeIds };
}

/** `GET /api/changes/:id/undo-preview` (owner): would undoing this change be refused, and by which later changes. */
export function undoPreview(context: ActionContext, changeId: string): Promise<UndoPreview> {
  return previewOf(
    context.organize,
    { actor: OrganizeActor.Owner, reason: null, now: context.now },
    { changeId },
  );
}
