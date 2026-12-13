/**
 * Ports of the organization engine (folders, subject moves, history). The Mongo store implements them; the engine in
 * `organize/` and the use cases in `actions/` depend only on these shapes.
 *
 * `OrganizeData` is the set of collections the engine reads and writes. `OrganizeStore.transaction` hands it to a
 * function bound to one database transaction (all or nothing); `OrganizeStore.read` is the same set without a
 * transaction, for plain reads. The unit of work is one transaction so that a batch (slice S1b) can run the same
 * step executor many times in it, and an undo can write its `undo` rows through the same path.
 */
import type { Proposal, ProposalState } from "@wa-agent/contracts";
import type {
  Actor,
  ChangeRecord,
  ChangeTarget,
  ChangeView,
  EventKind,
  Group,
  OrganizeActor,
  PanelEvent,
  PendingStatus,
  SessionRef,
  Subject,
  SubjectState,
} from "./domain.js";
import type { EventQuery, NewEvent } from "./ports.js";

export interface SubjectListQuery {
  /** Left out: every state. */
  states?: readonly SubjectState[];
  /** `null` = outside any folder; left out = any folder. */
  groupId?: string | null;
  limit: number;
}

/** What a step may set on a subject. The store sets `updatedAt` and adds 1 to `version`. */
export interface SubjectPatch {
  title?: string;
  /** Who wrote the title; set together with `title`. */
  titleBy?: OrganizeActor;
  status?: string;
  state?: SubjectState;
  groupId?: string | null;
  locked?: boolean;
  description?: string | null;
  mergedInto?: string | null;
  sessions?: SessionRef[];
}

export interface GroupPatch {
  title?: string;
  /** Who wrote the title; set together with `title`. */
  titleBy?: OrganizeActor;
  description?: string | null;
  color?: Group["color"];
  order?: number;
  state?: Group["state"];
  locked?: boolean;
}

export interface EventMove {
  id: string;
  subjectId: string | null;
  /** The subject the event leaves (stored as `movedFrom`). */
  movedFrom: string | null;
}

export interface EventStats {
  byKind: Partial<Record<EventKind, number>>;
  total: number;
  pendingOpen: number;
  pendingDone: number;
  /** `at` of the oldest event; null when the subject has none. */
  firstActivityAt: number | null;
}

export interface ChangeQuery {
  /** One change by id. */
  changeId?: string;
  subjectId?: string;
  groupId?: string;
  /** Changes whose `affectedEventIds` name this event. */
  eventId?: string;
  batchId?: string;
  actor?: OrganizeActor;
  since?: number;
  until?: number;
  limit: number;
  /** Only changes with `at` lower than this. */
  before?: number;
  includeUndone: boolean;
}

export interface GroupStore {
  get(id: string): Promise<Group | null>;
  /** Ordered by `order`, then creation time. */
  list(state?: Group["state"]): Promise<Group[]>;
  /** Highest `order` of every folder, or null when there is none. */
  highestOrder(): Promise<number | null>;
  insert(group: Group): Promise<void>;
  /** Applies the patch, adds 1 to `version` and sets `updatedAt`. */
  update(id: string, patch: GroupPatch, at: number): Promise<Group>;
  /** Live subjects (open or closed) in the folder, counted from the subjects. */
  liveSubjectCount(groupId: string): Promise<number>;
  liveSubjectCounts(): Promise<Record<string, number>>;
}

export interface SubjectStore {
  get(id: string): Promise<Subject | null>;
  getMany(ids: readonly string[]): Promise<Subject[]>;
  /** Ordered by `lastActivityAt` desc, then id desc. */
  list(query: SubjectListQuery): Promise<Subject[]>;
  insert(subject: Subject): Promise<void>;
  /** Applies the patch, adds 1 to `version` and sets `updatedAt`. */
  update(id: string, patch: SubjectPatch, at: number): Promise<Subject>;
  /**
   * Recounts `openPendingCount` from the events, raises `lastActivityAt` to `activityAt` when that is later, adds 1 to
   * `version` and sets `updatedAt`. Used when the membership of the events changed.
   */
  refresh(id: string, at: number, activityAt: number | null): Promise<Subject>;
  /**
   * A new event refreshed the subject: `lastActivityAt` moves forward (never back) and `openPendingCount` is recounted.
   * The version goes up only when the count changed (the plain refresh of the activity is not a write to the subject).
   */
  touch(id: string, at: number): Promise<Subject>;
  /** Subjects in state `merged` whose `mergedInto` is `id`. */
  tombstonesOf(id: string): Promise<Subject[]>;
}

export interface EventStore {
  get(id: string): Promise<PanelEvent | null>;
  getMany(ids: readonly string[]): Promise<PanelEvent[]>;
  list(query: EventQuery): Promise<PanelEvent[]>;
  /** Sets `subjectId` and `movedFrom` of each event. */
  move(moves: readonly EventMove[]): Promise<void>;
  /** Sets the title of the pending item and `titleBy`, the actor that wrote it. */
  setPendingTitle(id: string, title: string, by: OrganizeActor): Promise<void>;
  /** Sets the detail of the pending item and `detailBy`, or takes both away when `detail` is null. */
  setPendingDetail(id: string, detail: string | null, by: OrganizeActor | null): Promise<void>;
  /** Marks the pending item done (by and at recorded) or open again (both cleared). */
  setPendingStatus(id: string, status: PendingStatus, by: Actor, at: number): Promise<PanelEvent>;
  insert(event: NewEvent, at: number): Promise<PanelEvent>;
  countBySubject(subjectId: string): Promise<number>;
  stats(subjectId: string): Promise<EventStats>;
  /** Source message ids of the WhatsApp events of the subject (up to `limit`). */
  sourceMessageIds(subjectId: string, limit: number): Promise<string[]>;
}

export interface ChangeStore {
  insertMany(changes: readonly ChangeRecord[]): Promise<void>;
  get(id: string): Promise<ChangeRecord | null>;
  /** Newest first (`at` desc, then id desc). `undone` is true when an undo reverted the row. */
  list(query: ChangeQuery): Promise<ChangeView[]>;
  /** `at` of every change that counts for the hourly limit and is at or after `since`, oldest first. */
  agentStepTimes(since: number): Promise<number[]>;
  /** Marks `id` as reverted by the undo change `by`. */
  markUndone(id: string, by: string): Promise<void>;
  getMany(ids: readonly string[]): Promise<ChangeRecord[]>;
  /** Every row of a batch, oldest first (the order they were written in). */
  ofBatch(batchId: string): Promise<ChangeRecord[]>;
  /** The rows a change forced (`causedBy`), oldest first, undone or not. */
  causedBy(id: string): Promise<ChangeRecord[]>;
  /**
   * Rows written after `after` (by `at`, then id) that an undo may have to wait for: not undone, not an `undo`, and
   * either aimed at `target` or naming one of `eventIds` in `affectedEventIds`. Oldest first.
   */
  later(query: LaterChangesQuery): Promise<ChangeRecord[]>;
}

export interface LaterChangesQuery {
  after: Pick<ChangeRecord, "at" | "id">;
  target: ChangeTarget;
  eventIds?: readonly string[];
}

/** Collection `proposals`: a stored batch that changes nothing until the owner applies it. */
export interface ProposalStore {
  insert(proposal: Proposal): Promise<void>;
  get(id: string): Promise<Proposal | null>;
  /** Newest first. */
  list(query: { state?: ProposalState; limit: number }): Promise<Proposal[]>;
  countPending(): Promise<number>;
  /**
   * Moves a pending proposal to `applied` or `rejected`. Returns null when it is not pending (decided by another call
   * meanwhile): the write is the conflict that makes two concurrent decisions agree on one.
   */
  decide(
    id: string,
    decision: {
      state: Exclude<ProposalState, typeof ProposalState.Pending>;
      at: number;
      appliedBatchId: string | null;
      /** The steps the owner left out when applying, ascending; left out of the document when none. */
      skippedSteps?: readonly number[];
    },
  ): Promise<Proposal | null>;
}

/**
 * Serialization points inside a transaction. MongoDB isolates transactions by snapshot, so two transactions that write
 * DIFFERENT documents never conflict, even when each one decided from a document the other changed (write skew). A
 * step that decides from a document it does not otherwise write calls `touchSubject` / `touchGroup` on it; the
 * transaction that touched it then conflicts with any other writer of that document, and the database retries the
 * loser, which reads the new state. A touch changes nothing the owner can see: no `version`, no `updatedAt`.
 */
export interface GuardStore {
  /**
   * Makes the transactions that count the hourly limit (S-09) run one at a time: each writes the same guard document,
   * so a second one conflicts, is retried and counts again after the first committed.
   */
  serializeAgentSteps(): Promise<void>;
  /** Makes the transactions that count the pending proposals run one at a time (the limit of 30). */
  serializeProposals(): Promise<void>;
  /** The step read this subject (lock, state, tombstones) to decide; it conflicts with every other writer of it. */
  touchSubject(id: string): Promise<void>;
  /** The step read this folder (lock, active) to decide; it conflicts with every other writer of it. */
  touchGroup(id: string): Promise<void>;
}

export interface OrganizeData {
  /** A new id for a folder, subject or change; ids sort by creation time. */
  newId(): string;
  guards: GuardStore;
  groups: GroupStore;
  subjects: SubjectStore;
  events: EventStore;
  changes: ChangeStore;
  proposals: ProposalStore;
}

export interface OrganizeStore {
  /** Plain reads, no transaction. */
  readonly read: OrganizeData;
  /** Runs `work` in one transaction; an error thrown by `work` aborts it and propagates. */
  transaction<T>(work: (data: OrganizeData) => Promise<T>): Promise<T>;
  /** Runs `work` in a transaction that is aborted afterwards, so nothing it wrote persists; returns what `work` returned. */
  preview<T>(work: (data: OrganizeData) => Promise<T>): Promise<T>;
}

/** Reads the hourly step limit (`panel.organizeStepsPerHour`, default from the settings registry). */
export interface OrganizeLimits {
  organizeStepsPerHour(): number | Promise<number>;
}
