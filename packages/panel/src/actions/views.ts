import type { z } from "zod";
import type { viewBodySchema, viewUpdateSchema } from "../contracts/api.js";
import { type Actor, LIMITS, type PanelEvent, type View } from "../contracts/domain.js";
import { clip } from "./catalog.js";
import type { ActionContext } from "./context.js";
import { notFound } from "./errors.js";

export type ViewBody = z.infer<typeof viewBodySchema>;
export type ViewUpdate = z.infer<typeof viewUpdateSchema>;

export function listViews(
  context: ActionContext,
  query: { subjectId?: string | null; limit: number },
): Promise<View[]> {
  return context.repos.views.list(query);
}

export async function getView(context: ActionContext, id: string): Promise<View> {
  const view = await context.repos.views.get(id);
  if (view === null) throw notFound("view", id);
  return view;
}

/** Creates a view and an event `view_published` (in the subject, or without subject). */
export async function createView(
  context: ActionContext,
  body: ViewBody,
  by: Extract<Actor, "owner" | "agent">,
): Promise<{ view: View; event: PanelEvent }> {
  if (body.subjectId !== null && (await context.repos.subjects.get(body.subjectId)) === null) {
    throw notFound("subject", body.subjectId);
  }
  const view = await context.repos.views.create({
    subjectId: body.subjectId,
    title: body.title,
    format: body.format,
    body: body.body,
    createdBy: by,
  });
  const event = await context.repos.events.insert({
    subjectId: body.subjectId,
    kind: "view_published",
    at: context.now(),
    summary: clip(context.catalog.viewPublished(view.title), LIMITS.eventSummary),
    sessions: [],
    pending: null,
    source: { type: "agent" },
    viewId: view.id,
    createdBy: by,
  });
  if (body.subjectId !== null) await context.repos.subjects.touch(body.subjectId, event.at);

  context.bus.publish({ type: "view", viewId: view.id, subjectId: view.subjectId });
  context.bus.publish({ type: "event", eventId: event.id, subjectId: event.subjectId });
  if (body.subjectId !== null) context.bus.publish({ type: "subject", subjectId: body.subjectId });
  return { view, event };
}

export async function updateView(context: ActionContext, id: string, patch: ViewUpdate): Promise<View> {
  await getView(context, id);
  const view = await context.repos.views.update(id, patch);
  context.bus.publish({ type: "view", viewId: id, subjectId: view.subjectId });
  return view;
}
