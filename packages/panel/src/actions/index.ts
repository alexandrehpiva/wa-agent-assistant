import type {
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  SettingChangeRecord,
  SettingsPanelPatchBody,
  SettingsResponse,
} from "@wa-agent/contracts";
import type { AskResponse, HealthResponse, MessageView } from "../contracts/api.js";
import type { Actor, PanelEvent, Subject, SubjectState, View } from "../contracts/domain.js";
import type { EventQuery } from "../contracts/ports.js";
import { type AgentEventBody, agentPostEvent } from "./agent.js";
import { askAssistant } from "./assistant.js";
import { catalogFor } from "./catalog.js";
import type { ActionContext, ActionDeps } from "./context.js";
import { listEvents, moveEvent } from "./events.js";
import { health } from "./health.js";
import { messageOf } from "./messages.js";
import { reopenPending, resolvePending } from "./pending.js";
import {
  cancelAssistantSettings,
  confirmAssistantSettings,
  getSettings,
  patchAssistantSettings,
  patchPanelSettings,
  type SettingsHistoryQuery,
  settingsHistory,
} from "./settings.js";
import { getSubject, listSubjects, updateSubject } from "./subjects.js";
import { createView, getView, listViews, updateView, type ViewBody, type ViewUpdate } from "./views.js";

export type { AgentEventBody } from "./agent.js";
export type { ActionDeps } from "./context.js";
export { ActionError } from "./errors.js";
export type { SettingsHistoryQuery } from "./settings.js";
export type { ViewBody, ViewUpdate } from "./views.js";

/** The use cases the HTTP layer calls. Each write publishes its change on the bus. */
export interface Actions {
  health(): Promise<HealthResponse>;
  listSubjects(query: { state?: SubjectState; limit: number }): Promise<Subject[]>;
  getSubject(id: string): Promise<Subject>;
  updateSubject(id: string, patch: { title?: string; state?: SubjectState }): Promise<Subject>;
  listEvents(query: EventQuery): Promise<PanelEvent[]>;
  resolvePending(eventId: string, by: Actor): Promise<PanelEvent>;
  reopenPending(eventId: string, by: Actor): Promise<PanelEvent>;
  moveEvent(eventId: string, subjectId: string | null): Promise<PanelEvent>;
  messageOf(eventId: string, before: number, after: number): Promise<MessageView[]>;
  askAssistant(text: string, subjectId: string | null): Promise<AskResponse>;
  agentPostEvent(body: AgentEventBody): Promise<PanelEvent>;
  listViews(query: { subjectId?: string | null; limit: number }): Promise<View[]>;
  getView(id: string): Promise<View>;
  createView(
    body: ViewBody,
    by: Extract<Actor, "owner" | "agent">,
  ): Promise<{ view: View; event: PanelEvent }>;
  updateView(id: string, patch: ViewUpdate): Promise<View>;
  getSettings(): Promise<SettingsResponse>;
  patchAssistantSettings(body: AssistantConfigProposeInput): Promise<AssistantConfigProposeOutput>;
  /** The code goes to the assistant's gate and is not kept anywhere. */
  confirmAssistantSettings(body: {
    confirmationId: string;
    code: string;
  }): Promise<AssistantConfigConfirmOutput>;
  cancelAssistantSettings(body: { confirmationId: string }): Promise<{ cancelled: boolean }>;
  patchPanelSettings(body: SettingsPanelPatchBody): Promise<{ applied: string[]; version: number }>;
  settingsHistory(query: SettingsHistoryQuery): Promise<{ changes: SettingChangeRecord[] }>;
}

export function createActions(deps: ActionDeps): Actions {
  const context: ActionContext = {
    repos: deps.repos,
    daemon: deps.daemon,
    bus: deps.bus,
    catalog: catalogFor(deps.language),
    version: deps.version,
    now: deps.now ?? Date.now,
  };
  return {
    health: () => health(context),
    listSubjects: (query) => listSubjects(context, query),
    getSubject: (id) => getSubject(context, id),
    updateSubject: (id, patch) => updateSubject(context, id, patch),
    listEvents: (query) => listEvents(context, query),
    resolvePending: (eventId, by) => resolvePending(context, eventId, by),
    reopenPending: (eventId, by) => reopenPending(context, eventId, by),
    moveEvent: (eventId, subjectId) => moveEvent(context, eventId, subjectId),
    messageOf: (eventId, before, after) => messageOf(context, eventId, before, after),
    askAssistant: (text, subjectId) => askAssistant(context, text, subjectId),
    agentPostEvent: (body) => agentPostEvent(context, body),
    listViews: (query) => listViews(context, query),
    getView: (id) => getView(context, id),
    createView: (body, by) => createView(context, body, by),
    updateView: (id, patch) => updateView(context, id, patch),
    getSettings: () => getSettings(context),
    patchAssistantSettings: (body) => patchAssistantSettings(context, body),
    confirmAssistantSettings: (body) => confirmAssistantSettings(context, body),
    cancelAssistantSettings: (body) => cancelAssistantSettings(context, body),
    patchPanelSettings: (body) => patchPanelSettings(context, body),
    settingsHistory: (query) => settingsHistory(context, query),
  };
}
