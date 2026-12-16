/**
 * Ports between the panel's modules. The store (Mongo) implements the repositories; the daemon client implements
 * `DaemonPort`; the AI classifier implements `ClassifierPort`. Tests use fakes of these ports; production wires the
 * real implementations in `src/main`.
 */
import type {
  AccountUsageOutput,
  AgentTurnStatsOutput,
  AssistantConfigConfirmOutput,
  AssistantConfigGetOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  ClassifierCorrection,
  ReadOnlySetting,
  SettingChangeRecord,
} from "@wa-agent/contracts";
import { z } from "zod";
import {
  type Actor,
  EVENT_KINDS,
  type EventKind,
  LIMITS,
  type Outgoing,
  type PanelEvent,
  type PendingStatus,
  type SelfChatMessage,
  type SessionRef,
  type Subject,
  type SubjectState,
  sessionRefSchema,
  type View,
} from "./domain.js";

// ---- daemon ------------------------------------------------------------------------------------------------

export interface DaemonStatus {
  /** The daemon answered on its socket. */
  reachable: boolean;
  /** WhatsApp state as the daemon reports it (`connected`, `reconnecting`, ...); null when unreachable. */
  state: string | null;
  /** The account's own chat id (JID or phone), the self chat. Null until connected. */
  selfChat: string | null;
  latestSeq: number | null;
}

export interface AssistantTopicHint {
  id: string;
  title: string;
  status: string;
}

export interface AskResult {
  accepted: boolean;
  /** Plain-language reason when not accepted. */
  reason: string | null;
  runId: string | null;
}

/** The approved assistant configuration as the Settings screen reads it, with what the screen shows but never edits. */
export interface AssistantConfigSnapshot extends AssistantConfigGetOutput {
  readOnly: ReadOnlySetting[];
}

/**
 * The configuration calls of the daemon (actor `cli`, the only actor the assistant accepts for them). `code` of
 * `assistantConfigConfirm` goes straight to the assistant's gate: it is never stored, logged or returned.
 */
export interface SettingsDaemonPort {
  assistantConfigGet(): Promise<AssistantConfigSnapshot>;
  assistantConfigPropose(input: AssistantConfigProposeInput): Promise<AssistantConfigProposeOutput>;
  assistantConfigConfirm(input: {
    confirmationId: string;
    code: string;
  }): Promise<AssistantConfigConfirmOutput>;
  assistantConfigCancel(input: { confirmationId: string }): Promise<{ cancelled: boolean }>;
  /** Plan usage of the accounts; `available` is false when the assistant has no account manager. */
  accountUsage(): Promise<AccountUsageOutput>;
}

/** Everything the panel needs from the assistant's daemon (unix socket RPC, actor `cli`). */
export interface DaemonPort extends SettingsDaemonPort {
  status(): Promise<DaemonStatus>;
  /** Long-poll for self-chat messages after `sinceSeq` (own messages included). */
  waitSelfChat(input: { selfChat: string; sinceSeq: number; timeoutMs: number; limit: number }): Promise<{
    items: SelfChatMessage[];
    cursor: number;
  }>;
  /** Self-chat page older than `before` (epoch ms), newest first; used for the first backfill. */
  listSelfChat(input: { selfChat: string; before?: number; limit: number }): Promise<SelfChatMessage[]>;
  /** The message plus neighbours, fetched on demand for the UI. */
  messageContext(input: {
    selfChat: string;
    messageId: string;
    before: number;
    after: number;
  }): Promise<SelfChatMessage[]>;
  /** The assistant's own working-memory topics, used as naming hints. Empty when unavailable. */
  assistantTopics(): Promise<AssistantTopicHint[]>;
  /** Hands a request to the assistant as if the owner had written it in the self chat. */
  askAssistant(text: string): Promise<AskResult>;
  /**
   * The turns of the assistant that ended in `[since, until)`, with no text (duty measurement). Rejects when the
   * assistant does not answer or does not have the route yet; the caller degrades.
   */
  agentTurnStats(input: { since: number; until: number }): Promise<AssistantTurnStat[]>;
}

/** One turn of the assistant as the duty measurement reads it. */
export type AssistantTurnStat = AgentTurnStatsOutput["turns"][number];

// ---- classifier --------------------------------------------------------------------------------------------

/**
 * `batch`: classify new messages (and settle pending items they affect). `review`: no new messages; look again at
 * every open pending item against what happened since.
 */
export const ClassifierMode = { Batch: "batch", Review: "review" } as const;
export type ClassifierMode = (typeof ClassifierMode)[keyof typeof ClassifierMode];

export interface OpenPendingContext {
  eventId: string;
  subjectId: string | null;
  title: string;
  openedAt: number;
}

/** A pending item finished lately; the classifier may reopen it when the situation turned back. */
export interface RecentlyDoneContext {
  eventId: string;
  subjectId: string | null;
  title: string;
  doneAt: number;
  doneBy: Actor;
}

/** One of the latest events of a subject, so the classifier sees how the situation developed. */
export interface RecentEventContext {
  eventId: string;
  subjectId: string;
  at: number;
  kind: EventKind;
  summary: string;
  pendingTitle: string | null;
  pendingStatus: PendingStatus | null;
}

export interface ClassifierInput {
  mode: ClassifierMode;
  /** Configured language of titles, statuses and summaries (e.g. `pt-BR`). */
  language: string;
  /** Empty in `review` mode. */
  messages: SelfChatMessage[];
  subjects: Pick<Subject, "id" | "title" | "status" | "sessions">[];
  openPendings: OpenPendingContext[];
  recentlyDone: RecentlyDoneContext[];
  recentEvents: RecentEventContext[];
  assistantTopics: AssistantTopicHint[];
}

export const PendingAction = { Resolve: "resolve", Reopen: "reopen", Retitle: "retitle" } as const;
export type PendingAction = (typeof PendingAction)[keyof typeof PendingAction];
export const PENDING_ACTIONS = Object.values(PendingAction) as [PendingAction, ...PendingAction[]];

/**
 * A change to a pending item. The target is an existing event id (an open pending for `resolve` and `retitle`, a
 * recently done one for `reopen`) or the `seq` of a message of this batch whose item opened a pending item.
 */
export const pendingChangeSchema = z.strictObject({
  target: z.union([z.strictObject({ eventId: z.string() }), z.strictObject({ seq: z.number().int() })]),
  action: z.enum(PENDING_ACTIONS),
  /** The new title; required (and only used) for `retitle`, null otherwise. */
  title: z.string().min(1).max(LIMITS.pendingTitle).nullable(),
});
export type PendingChange = z.infer<typeof pendingChangeSchema>;

/**
 * Output contract of the classifier (also the JSON Schema given to the model). `subjectRef` is either the id of
 * an existing subject or a `new:<label>` key declared in `newSubjects`. `null` = could not place it.
 */
export const classifierOutputSchema = z.strictObject({
  newSubjects: z.array(
    z.strictObject({
      ref: z.string().regex(/^new:[a-z0-9-]{1,40}$/),
      title: z.string().min(1).max(LIMITS.subjectTitle),
      status: z.string().max(LIMITS.subjectStatus),
    }),
  ),
  items: z.array(
    z.strictObject({
      seq: z.number().int(),
      subjectRef: z.string().nullable(),
      kind: z.enum(EVENT_KINDS),
      summary: z.string().min(1).max(LIMITS.eventSummary),
      sessions: z.array(sessionRefSchema),
      pendingTitle: z.string().min(1).max(LIMITS.pendingTitle).nullable(),
    }),
  ),
  /** Closes, reopens or retitles pending items, in `batch` and in `review` mode. */
  pendingChanges: z.array(pendingChangeSchema),
  statusUpdates: z.array(
    z.strictObject({ subjectRef: z.string(), status: z.string().min(1).max(LIMITS.subjectStatus) }),
  ),
});
export type ClassifierOutput = z.infer<typeof classifierOutputSchema>;

export interface ClassifierPort {
  classify(input: ClassifierInput): Promise<ClassifierOutput>;
}

// ---- repositories ------------------------------------------------------------------------------------------

export interface SubjectRepository {
  /** Ordered by `lastActivityAt` desc. */
  list(query: { state?: SubjectState; limit: number }): Promise<Subject[]>;
  get(id: string): Promise<Subject | null>;
  /**
   * Links the sessions a message names to the subject: merged by code, never duplicated. The only write to a subject
   * that ingestion makes itself; titles, statuses, states, lines of history and every other write go through the
   * organization engine (`ClassifierWriter` for the classifier).
   */
  addSessions(id: string, sessions: SessionRef[]): Promise<Subject>;
  /** Moves `lastActivityAt` forward (never back) and recomputes `openPendingCount`. */
  touch(id: string, at: number): Promise<Subject>;
}

/** An event to insert. `movedFrom` is null until an organization step moves it, so the caller never sets it. */
export type NewEvent = Omit<PanelEvent, "id" | "createdAt" | "movedFrom">;

export interface EventQuery {
  /** `null` = events without a subject; left out = events of every subject (e.g. all open pending items). */
  subjectId?: string | null;
  filter: "all" | "pending_open" | "pending_done";
  /** Only events of these kinds. */
  kinds?: readonly EventKind[];
  /** Only events with `at` at or after this (epoch ms). */
  from?: number;
  /** Only events with `at` at or before this (epoch ms). */
  to?: number;
  limit: number;
  /**
   * Pagination cursor: the `at` and `id` of the last event already seen. With both, the page continues strictly
   * after that event in the (`at` desc, `id` desc) order, so events that share an `at` are neither skipped nor
   * repeated. With `before` alone, only events with `at` lower than it.
   */
  before?: number;
  beforeId?: string;
}

export interface EventRepository {
  /** Ordered by `at` desc, then id desc. */
  list(query: EventQuery): Promise<PanelEvent[]>;
  get(id: string): Promise<PanelEvent | null>;
  /** Idempotent for WhatsApp events: a second insert with the same `source.messageId` returns the existing one. */
  insert(event: NewEvent): Promise<PanelEvent>;
  move(id: string, subjectId: string | null): Promise<PanelEvent>;
  openPendings(limit: number): Promise<PanelEvent[]>;
  /** Pending items finished at or after `since` (epoch ms), most recently finished first. */
  recentlyDone(since: number, limit: number): Promise<PanelEvent[]>;
  countOpenPendings(subjectId: string): Promise<number>;
  /**
   * Records that an outgoing message references the pending item of this event: its id is added to
   * `pending.linkedOutgoingIds` once (a repeat moves it to the end), whatever the status of the item, and the list keeps
   * at most `PANEL_LIMITS.pendingLinkedOutgoing` ids, dropping the oldest. Not an organization change, so it has no
   * history entry. Does nothing when the event has no pending item.
   */
  linkOutgoing(eventId: string, outgoingId: string): Promise<void>;
}

export interface ViewRepository {
  list(query: { subjectId?: string | null; limit: number }): Promise<View[]>;
  get(id: string): Promise<View | null>;
  create(input: Omit<View, "id" | "createdAt" | "updatedAt">): Promise<View>;
  update(id: string, patch: { title?: string; body?: string }): Promise<View>;
}

export interface OutgoingRepository {
  create(input: Omit<Outgoing, "id" | "createdAt">): Promise<Outgoing>;
  list(limit: number): Promise<Outgoing[]>;
  /** The messages with these ids (the ones that exist), oldest first. */
  getMany(ids: readonly string[]): Promise<Outgoing[]>;
}

export interface IngestState {
  lastSeq: number | null;
  lastBatchAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  backfilled: boolean;
}

export interface IngestStateRepository {
  get(): Promise<IngestState>;
  save(patch: Partial<IngestState>): Promise<IngestState>;
}

/** The panel's own settings, with the version the Settings routes check (`0` until the first change). */
export interface PanelSettingsSnapshot {
  version: number;
  /** Only keys that differ from the default; a key that is absent is at its default. */
  values: Record<string, number | null>;
}

/** What the engine reads from the panel settings. Defaults come from the registry, so the answer is always a number. */
export interface PanelSettingsReader {
  /** Steps per hour the assistant and sessions may take in the organization (S-09); 0 means proposals only. */
  organizeStepsPerHour(): Promise<number>;
  /** Seconds the undo notice stays on screen. */
  undoToastSeconds(): Promise<number>;
}

export interface SettingsRepository extends PanelSettingsReader {
  read(): Promise<PanelSettingsSnapshot>;
  /**
   * Writes the new values and bumps the version only when the stored version is still `expectedVersion`, and records
   * one history row per change. Returns the new version, or `null` when the version moved meanwhile.
   */
  apply(
    expectedVersion: number,
    values: Record<string, number | null>,
    records: SettingRecordInput[],
  ): Promise<number | null>;
  /** Records history rows of changes made elsewhere (the assistant's configuration). */
  record(records: SettingRecordInput[]): Promise<void>;
  history(query: {
    scope?: SettingChangeRecord["scope"];
    limit: number;
    before?: number;
  }): Promise<SettingChangeRecord[]>;
}

/** A history row to insert; the id and the time are given by the repository. */
export type SettingRecordInput = Omit<SettingChangeRecord, "id" | "at">;

/** What the classifier had to do that the assistant could have done in the turn (spec section 9). */
export type NewClassifierCorrection = Omit<ClassifierCorrection, "at">;

export interface ClassifierCorrectionRepository {
  /** Stores the corrections of one processed batch, all stamped with `at`. An empty list stores nothing. */
  record(corrections: NewClassifierCorrection[], at: number): Promise<void>;
  /** The corrections whose batch window overlaps `[since, until)`, oldest window first. */
  list(query: { since: number; until: number }): Promise<ClassifierCorrection[]>;
}

// ---- classifier writes through the organization engine ------------------------------------------------------

/** How a write by the classifier ended. A locked target is skipped, not an error (spec section 3, S-06). */
export const ClassifierWriteResult = {
  Applied: "applied",
  Locked: "locked",
  Unchanged: "unchanged",
} as const;
export type ClassifierWriteResult = (typeof ClassifierWriteResult)[keyof typeof ClassifierWriteResult];

/**
 * What the classifier writes about the organization: creating a subject outside any folder, a subject status, and
 * resolving, reopening or retitling a pending item. The engine records each write as a change by the actor
 * `classifier` and refuses what the owner locked. Placing an event in a subject is ingest, not an organization write:
 * it is not here and writes no change row. The classifier is not limited by the hourly step limit.
 */
export interface ClassifierWriter {
  /** Creates an open subject outside any folder, as active as `at` (the time of the message that made it). */
  createSubject(input: {
    title: string;
    status: string;
    at: number;
  }): Promise<{ subject: Subject; changeId: string }>;
  /**
   * The subject a new event may be filed under: a merged one is followed to its destination (S-17), an archived or
   * missing one is not used (null).
   */
  placeable(subjectId: string): Promise<Subject | null>;
  setStatus(
    subjectId: string,
    status: string,
  ): Promise<{ result: ClassifierWriteResult; changeId: string | null }>;
  /** Marks the item done at `at` or open again. `changeId` is null when it was already in that state. */
  setPending(
    eventId: string,
    status: PendingStatus,
    at: number,
  ): Promise<{ event: PanelEvent; changeId: string | null }>;
  retitlePending(
    eventId: string,
    title: string,
  ): Promise<{ result: ClassifierWriteResult; event: PanelEvent | null; changeId: string | null }>;
}

export interface Repositories {
  settings: SettingsRepository;
  subjects: SubjectRepository;
  events: EventRepository;
  views: ViewRepository;
  outgoing: OutgoingRepository;
  ingest: IngestStateRepository;
  corrections: ClassifierCorrectionRepository;
}
