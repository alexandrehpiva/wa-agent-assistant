/** Fixtures for the organization tests: folders, subjects and events with fictitious data, built through the engine. */
import type { OrganizeStepBody } from "@wa-agent/contracts";
import { ActionError } from "../../src/actions/index.js";
import type { OrganizeActor, PanelEvent, StepName, Subject } from "../../src/contracts/domain.js";
import type { NewEvent } from "../../src/contracts/ports.js";
import type { WriteResponse } from "../../src/organize/response.js";
import type { TestStack } from "./server-actions.js";

export type StepBody = OrganizeStepBody<StepName>;

export function createWorld(stack: TestStack) {
  const { actions, repos } = stack;

  async function step(
    tool: StepName,
    body: StepBody,
    actor: OrganizeActor = "owner",
  ): Promise<WriteResponse> {
    return actions.organizeStep(tool, body, actor);
  }

  async function group(title: string, actor: OrganizeActor = "owner"): Promise<string> {
    const reason = actor === "owner" ? {} : { reason: "organizing" };
    return (await step("group_create", { title, ...reason }, actor)).target.id;
  }

  async function subject(title: string, groupId?: string): Promise<Subject> {
    const created = await step("subject_create", { title, ...(groupId === undefined ? {} : { groupId }) });
    return actions.getSubject(created.target.id);
  }

  async function event(
    subjectId: string | null,
    at: number,
    patch: Partial<NewEvent> = {},
  ): Promise<PanelEvent> {
    const inserted = await repos.events.insert({
      subjectId,
      kind: "note",
      at,
      summary: `Nota de ${at}`,
      sessions: [],
      pending: null,
      source: { type: "agent" },
      viewId: null,
      createdBy: "agent",
      ...patch,
    });
    // A subject's activity follows its events, as the use cases that insert events keep it.
    if (subjectId !== null) await repos.subjects.touch(subjectId, at);
    return inserted;
  }

  async function pendingEvent(subjectId: string | null, at: number, title = "Responder a Ana") {
    return event(subjectId, at, {
      pending: { title, status: "open", openedAt: at, doneAt: null, doneBy: null },
    });
  }

  return { step, group, subject, event, pendingEvent };
}

export type World = ReturnType<typeof createWorld>;

/** The error a promise fails with, as the `ActionError` the HTTP layer maps. */
export async function failureOf(promise: Promise<unknown>): Promise<ActionError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ActionError) return error;
    throw error;
  }
  throw new Error("expected the action to fail");
}
