import type {
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  BatchBody,
  BatchResponse,
  CompareResponse,
  DutyResponse,
  GroupPatchBody,
  GroupWriteResponse,
  OrganizeStepBody,
  PendingContext,
  Proposal,
  ProposalApplyBody,
  ProposalState,
  ProposeInput,
  SettingChangeRecord,
  SettingsPanelPatchBody,
  SettingsResponse,
  SimilarResponse,
  SubjectDetail,
  SubjectPatchResponse,
  UndoBody,
  UndoDone,
  UndoPreview,
} from "@wa-agent/contracts";
import type { AskResponse, HealthResponse, MessageView, PendingRefInput } from "../contracts/api.js";
import type {
  Actor,
  ChangeView,
  GroupView,
  OrganizeActor,
  PanelEvent,
  PanelGroupState,
  StepName,
  Subject,
  View,
} from "../contracts/domain.js";
import type { EventQuery } from "../contracts/ports.js";
import type { PanelSettingsView } from "../contracts/settings.js";
import type { WriteResponse } from "../organize/response.js";
import type { SimilarQuery } from "../organize/similar.js";
import { type AgentEventBody, type AgentPostResult, agentPostEvent } from "./agent.js";
import { askAssistant } from "./assistant.js";
import { organizeBatch } from "./batch.js";
import { catalogFor } from "./catalog.js";
import type { ActionContext, ActionDeps } from "./context.js";
import { dutyReport } from "./duty.js";
import { type EventsView, listEvents, moveEvent } from "./events.js";
import { createGroup, type GroupCreateBody, groupsOf, patchGroup } from "./groups.js";
import { health } from "./health.js";
import { registryLimits } from "./limits.js";
import { messageOf } from "./messages.js";
import { type ChangesQuery, compare, listChanges, similar } from "./organize-reads.js";
import { organizeStep } from "./organize-step.js";
import { type PendingStatusResult, reopenPending, resolvePending } from "./pending.js";
import { loadPendingContext } from "./pending-context.js";
import { applyProposalAction, proposalsOf, propose, rejectProposalAction } from "./proposals.js";
import {
  cancelAssistantSettings,
  confirmAssistantSettings,
  getPanelSettings,
  getSettings,
  patchAssistantSettings,
  patchPanelSettings,
  type SettingsHistoryQuery,
  settingsHistory,
} from "./settings.js";
import { patchSubject, type SubjectPatchBody } from "./subject-patch.js";
import { getSubject, getSubjectDetail, listSubjects, type SubjectsListQuery } from "./subjects.js";
import { organizeUndo, undoPreview } from "./undo.js";
import { createView, getView, listViews, updateView, type ViewBody, type ViewUpdate } from "./views.js";

export type { AgentEventBody, AgentPostResult } from "./agent.js";
export type { ChatActionDeps, ChatActions, ChatSendResult } from "./chat.js";
export { createChatActions } from "./chat.js";
export type { ActionDeps } from "./context.js";
export { ActionError } from "./errors.js";
export type { EventsView } from "./events.js";
export type { GroupCreateBody } from "./groups.js";
export type { SettingsHistoryQuery } from "./settings.js";
export type { SubjectPatchBody } from "./subject-patch.js";
export type { SubjectsListQuery } from "./subjects.js";
export type { ViewBody, ViewUpdate } from "./views.js";

/** The use cases the HTTP layer calls. Each write publishes its change on the bus. */
export interface Actions {
  health(): Promise<HealthResponse>;
  /** Weekly measurement of the assistant's panel duty (owner only; indicative, blocks nothing). */
  duty(weeks?: number): Promise<DutyResponse>;
  listSubjects(query: SubjectsListQuery): Promise<Subject[]>;
  getSubject(id: string): Promise<Subject>;
  getSubjectDetail(id: string): Promise<SubjectDetail>;
  /** Owner: each field present is its own change, in one batch. */
  updateSubject(id: string, patch: SubjectPatchBody): Promise<SubjectPatchResponse>;
  listEvents(query: EventQuery): Promise<EventsView>;
  resolvePending(eventId: string, by: OrganizeActor): Promise<PendingStatusResult>;
  reopenPending(eventId: string, by: OrganizeActor): Promise<PendingStatusResult>;
  /** Everything the panel holds about one pending item (owner only): detail, origin, history. */
  pendingContext(eventId: string): Promise<PendingContext>;
  moveEvent(eventId: string, subjectId: string | null): Promise<PanelEvent>;
  listGroups(state: PanelGroupState): Promise<GroupView[]>;
  createGroup(body: GroupCreateBody): Promise<GroupWriteResponse>;
  patchGroup(groupId: string, body: GroupPatchBody): Promise<GroupWriteResponse>;
  /** One of the 13 organization steps, as `actor` (the owner, the assistant or a session). */
  organizeStep(
    tool: StepName,
    body: OrganizeStepBody<StepName>,
    actor: OrganizeActor,
  ): Promise<WriteResponse>;
  compare(a: string, b: string): Promise<CompareResponse>;
  similar(query: SimilarQuery): Promise<SimilarResponse>;
  listChanges(query: ChangesQuery): Promise<ChangeView[]>;
  /** A batch of up to 50 steps, all or nothing; with `dryRun` a preview that changes nothing. */
  organizeBatch(body: BatchBody, actor: OrganizeActor): Promise<BatchResponse>;
  /** Undoes a change (with what it forced) or a whole batch; with `dryRun` only says whether it would be refused. */
  organizeUndo(body: UndoBody, actor: OrganizeActor): Promise<UndoDone | UndoPreview>;
  undoPreview(changeId: string): Promise<UndoPreview>;
  listProposals(state: ProposalState | undefined): Promise<Proposal[]>;
  propose(input: ProposeInput, actor: Extract<OrganizeActor, "assistant" | "session">): Promise<Proposal>;
  applyProposal(proposalId: string, body: ProposalApplyBody): Promise<BatchResponse>;
  rejectProposal(proposalId: string): Promise<Proposal>;
  messageOf(eventId: string, before: number, after: number): Promise<MessageView[]>;
  askAssistant(
    text: string,
    subjectId: string | null,
    pendingRefs?: readonly PendingRefInput[],
  ): Promise<AskResponse>;
  agentPostEvent(
    body: AgentEventBody,
    actor: Extract<OrganizeActor, "assistant" | "session">,
  ): Promise<AgentPostResult>;
  listViews(query: { subjectId?: string | null; limit: number }): Promise<View[]>;
  getView(id: string): Promise<View>;
  createView(
    body: ViewBody,
    by: Extract<Actor, "owner" | "agent">,
  ): Promise<{ view: View; event: PanelEvent }>;
  updateView(id: string, patch: ViewUpdate): Promise<View>;
  getSettings(): Promise<SettingsResponse>;
  /** The panel's own values, without the assistant: the screen reads them even when the assistant is down. */
  getPanelSettings(): Promise<PanelSettingsView>;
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
    organize: deps.organize,
    limits: deps.limits ?? registryLimits,
    catalog: catalogFor(deps.language),
    version: deps.version,
    now: deps.now ?? Date.now,
  };
  return {
    health: () => health(context),
    duty: (weeks) => dutyReport(context, weeks),
    listSubjects: (query) => listSubjects(context, query),
    getSubject: (id) => getSubject(context, id),
    getSubjectDetail: (id) => getSubjectDetail(context, id),
    updateSubject: (id, patch) => patchSubject(context, id, patch),
    listEvents: (query) => listEvents(context, query),
    resolvePending: (eventId, by) => resolvePending(context, eventId, by),
    reopenPending: (eventId, by) => reopenPending(context, eventId, by),
    pendingContext: (eventId) => loadPendingContext(context, eventId),
    moveEvent: (eventId, subjectId) => moveEvent(context, eventId, subjectId),
    listGroups: (state) => groupsOf(context, state),
    createGroup: (body) => createGroup(context, body),
    patchGroup: (groupId, body) => patchGroup(context, groupId, body),
    organizeStep: (tool, body, actor) => organizeStep(context, tool, body, actor),
    compare: (a, b) => compare(context, a, b),
    similar: (query) => similar(context, query),
    listChanges: (query) => listChanges(context, query),
    organizeBatch: (body, actor) => organizeBatch(context, body, actor),
    organizeUndo: (body, actor) => organizeUndo(context, body, actor),
    undoPreview: (changeId) => undoPreview(context, changeId),
    listProposals: (state) => proposalsOf(context, state),
    propose: (input, actor) => propose(context, input, actor),
    applyProposal: (proposalId, body) => applyProposalAction(context, proposalId, body),
    rejectProposal: (proposalId) => rejectProposalAction(context, proposalId),
    messageOf: (eventId, before, after) => messageOf(context, eventId, before, after),
    askAssistant: (text, subjectId, pendingRefs) => askAssistant(context, text, subjectId, pendingRefs),
    agentPostEvent: (body, actor) => agentPostEvent(context, body, actor),
    listViews: (query) => listViews(context, query),
    getView: (id) => getView(context, id),
    createView: (body, by) => createView(context, body, by),
    updateView: (id, patch) => updateView(context, id, patch),
    getSettings: () => getSettings(context),
    getPanelSettings: () => getPanelSettings(context),
    patchAssistantSettings: (body) => patchAssistantSettings(context, body),
    confirmAssistantSettings: (body) => confirmAssistantSettings(context, body),
    cancelAssistantSettings: (body) => cancelAssistantSettings(context, body),
    patchPanelSettings: (body) => patchPanelSettings(context, body),
    settingsHistory: (query) => settingsHistory(context, query),
  };
}
