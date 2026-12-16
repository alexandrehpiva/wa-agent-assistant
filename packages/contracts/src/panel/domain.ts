/**
 * Domain contract of the subjects panel: subjects, events (with an optional pending item), views and outgoing
 * messages, with their limits and enumerations. These are the strict, canonical shapes of what the panel stores and
 * serves; the tolerant shapes the assistant uses to read the panel are in `api.ts`.
 */
import { z } from "zod";
import { CHAT_LIMITS } from "../chat/constants.js";

/** Size limits of the panel contract (the panel refuses anything larger). */
export const PANEL_LIMITS = {
  subjectTitle: 120,
  subjectStatus: 600,
  eventSummary: 600,
  pendingTitle: 200,
  /** Free text the assistant or a session may attach to a pending item (what it wants the owner to approve, and why). */
  pendingDetail: 2000,
  /** The short reason the assistant gives when it marks something as worth the owner's special attention. */
  attentionReason: 120,
  sessionCode: 40,
  sessionName: 200,
  viewTitle: 200,
  viewBody: 500_000,
  outgoingText: 4000,
  /** Pending items one message can reference (the chat's own limit, one number for one rule). */
  pendingRefs: CHAT_LIMITS.pendingRefsMax,
  /** Links from messages to one pending item that are kept (`linkedOutgoingIds`); past it the oldest are dropped. */
  pendingLinkedOutgoing: 200,
  /** Entries of the history the panel hands over with a pending item (events, owner messages and changes together). */
  pendingContextEntries: 24,
  /** Characters of the source message of a pending item that the panel hands over with it. */
  pendingContextOrigin: 1500,
  groupTitle: 80,
  groupDescription: 600,
  subjectDescription: 600,
  /** Reason of an organization change. Required for the assistant and sessions, optional for the owner. */
  changeReason: 200,
  proposalTitle: 120,
  proposalExplanation: 600,
  /** Alias a batch step gives to the folder or subject it creates (`as`, and `{ ref }` in later steps). */
  stepAlias: 40,
  /** Steps in one batch (and in one proposal). */
  batchSteps: 50,
  /** Event ids in one `events_move` step. */
  eventsPerMove: 50,
  /** Event ids a change record keeps in `affectedEventIds`; `affectedEventCount` holds the real number. */
  affectedEventIds: 500,
  /** `order` of a folder, inclusive. */
  groupOrderMax: 1_000_000,
  /** A new folder gets the highest `order` plus this. */
  groupOrderStep: 100,
  /** Proposals that can be pending at the same time (the next one is `rate_limited`). */
  pendingProposals: 30,
  /** Source message ids `wa_panel_compare` lists as shared by two subjects. */
  compareSharedMessages: 50,
} as const;

export const PANEL_EVENT_LIMIT = { default: 50, max: 200 } as const;
export const PANEL_SUBJECT_LIMIT = { default: 50, max: 200 } as const;
/** Size of the page of `wa_panel_changes` and of `GET /api/changes`. */
export const PANEL_CHANGE_LIMIT = { default: 50, max: 200 } as const;
/** `limit` of `wa_panel_find_similar`. */
export const PANEL_SIMILAR_LIMIT = { default: 5, max: 10 } as const;
/** A candidate of `wa_panel_find_similar` needs at least this `titleTokenOverlap` or a shared session. */
export const PANEL_SIMILAR_MIN_TITLE_OVERLAP = 0.3;

/**
 * State of a subject. `merged` is a tombstone (`mergedInto` points at a live subject) and `archived` is reached only by
 * undoing `subject_create`; both are hidden from the default lists and neither can change state.
 */
export const PanelSubjectState = {
  Open: "open",
  Closed: "closed",
  Merged: "merged",
  Archived: "archived",
} as const;
export type PanelSubjectState = (typeof PanelSubjectState)[keyof typeof PanelSubjectState];

/** Filter of the event list by pending item. */
export const PanelEventFilter = {
  All: "all",
  PendingOpen: "pending_open",
  PendingDone: "pending_done",
} as const;
export type PanelEventFilter = (typeof PanelEventFilter)[keyof typeof PanelEventFilter];

/** The two states a subject can be set to by hand; `merged` and `archived` are reached only by other steps. */
export const SETTABLE_SUBJECT_STATES = [PanelSubjectState.Open, PanelSubjectState.Closed] as const;

export const PanelViewFormat = { Markdown: "markdown", Html: "html" } as const;
export type PanelViewFormat = (typeof PanelViewFormat)[keyof typeof PanelViewFormat];

/** Who wrote a record in the panel. Only `owner` is verified; the rest may carry third-party text. `classifier` is the AI classification of the self chat. */
export const PanelActor = { Classifier: "classifier", Owner: "owner", Agent: "agent" } as const;
export type PanelActor = (typeof PanelActor)[keyof typeof PanelActor];

/**
 * Who made an organization change (the `actor` of a `Change`, the author of a proposal). It is separate from
 * `PanelActor` on purpose: `PanelActor` says who wrote a stored record and has a single `agent` for everything that
 * comes through the agent token, while organization history has to tell the assistant itself from a work session
 * (their undo rights differ). The panel maps the two: `assistant` and `session` are both `agent` in `PanelActor`,
 * and the RPC actors `assistant` -> `assistant`; `mcp`, `session`, `cli` -> `session` (header `X-Panel-Actor`).
 */
export const OrganizeActor = {
  Owner: "owner",
  Assistant: "assistant",
  Session: "session",
  Classifier: "classifier",
} as const;
export type OrganizeActor = (typeof OrganizeActor)[keyof typeof OrganizeActor];
export const ORGANIZE_ACTORS = Object.values(OrganizeActor) as [OrganizeActor, ...OrganizeActor[]];

/** The only values of the header `X-Panel-Actor` the panel accepts from the agent token; anything else is `session`. */
export const AGENT_ACTOR_HEADER = "x-panel-actor";
export const AGENT_HEADER_ACTORS = [OrganizeActor.Assistant, OrganizeActor.Session] as const;

/** What an event is about. Chosen by the classifier (or the writer of the event); `other` when nothing fits. */
export const PanelEventKind = {
  OwnerMessage: "owner_message",
  AssistantReply: "assistant_reply",
  SessionReport: "session_report",
  SessionQuestion: "session_question",
  WatchAlert: "watch_alert",
  ApprovalRequest: "approval_request",
  PanelMessage: "panel_message",
  Note: "note",
  ViewPublished: "view_published",
  Other: "other",
} as const;
export type PanelEventKind = (typeof PanelEventKind)[keyof typeof PanelEventKind];
export const PANEL_EVENT_KINDS = Object.values(PanelEventKind) as [PanelEventKind, ...PanelEventKind[]];

/** Kind of an event that is just a note (the default of `wa_panel_post`). */
export const NOTE_EVENT_KIND = PanelEventKind.Note;

/** Value of the `subjectId` filter that selects events not placed in any subject. */
export const NO_SUBJECT = "none";

export const PanelPendingStatus = { Open: "open", Done: "done" } as const;
export type PanelPendingStatus = (typeof PanelPendingStatus)[keyof typeof PanelPendingStatus];

export const PanelOutgoingStatus = { Accepted: "accepted", Refused: "refused", Failed: "failed" } as const;
export type PanelOutgoingStatus = (typeof PanelOutgoingStatus)[keyof typeof PanelOutgoingStatus];

export const actorSchema = z.enum([PanelActor.Classifier, PanelActor.Owner, PanelActor.Agent]);
export const organizeActorSchema = z.enum(ORGANIZE_ACTORS);

/** Id of a folder, subject, event, change or proposal as the callers send it. */
export const entityIdSchema = z.string().min(1).max(128);

export const sessionRefSchema = z.strictObject({
  code: z.string().trim().min(1).max(PANEL_LIMITS.sessionCode),
  name: z.string().trim().max(PANEL_LIMITS.sessionName).nullable(),
});
export type SessionRef = z.infer<typeof sessionRefSchema>;

export const SUBJECT_STATES = [
  PanelSubjectState.Open,
  PanelSubjectState.Closed,
  PanelSubjectState.Merged,
  PanelSubjectState.Archived,
] as const;

export const subjectSchema = z
  .strictObject({
    id: z.string(),
    title: z.string().min(1).max(PANEL_LIMITS.subjectTitle),
    /** Current situation in one or two sentences, in the configured language. */
    status: z.string().max(PANEL_LIMITS.subjectStatus),
    state: z.enum(SUBJECT_STATES),
    sessions: z.array(sessionRefSchema),
    openPendingCount: z.number().int().min(0),
    /** Epoch ms of the most recent event (or creation). Drives the ordering of the list. */
    lastActivityAt: z.number().int(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    createdBy: actorSchema,
    /** Who last wrote the title; absent means the creator. Text written by anyone but the owner is read as unverified. */
    titleBy: organizeActorSchema.optional(),
    /** Folder the subject is in; `null` = outside any folder. Must reference an active folder. */
    groupId: z.string().nullable(),
    /** Set by the owner only; refuses organization writes by the assistant, sessions and the classifier. */
    locked: z.boolean(),
    description: z.string().max(PANEL_LIMITS.subjectDescription).nullable(),
    /** Set only when `state` is `merged` (a tombstone), and then always. */
    mergedInto: z.string().nullable(),
    /** Starts at 1; +1 on every write that changes a stored field or the membership of the events. */
    version: z.number().int().min(1),
  })
  .refine((subject) => (subject.state === PanelSubjectState.Merged) === (subject.mergedInto !== null), {
    message: "mergedInto is set exactly when the state is merged",
  });
export type Subject = z.infer<typeof subjectSchema>;

/**
 * What a subject document that was stored before the organization fields existed reads as. The panel applies it when
 * it reads such a document, so no migration is needed.
 */
export const SUBJECT_DEFAULTS = {
  groupId: null,
  locked: false,
  description: null,
  mergedInto: null,
  version: 1,
} as const;

/** Same for an event stored before `movedFrom` existed. */
export const EVENT_DEFAULTS = { movedFrom: null } as const;

/**
 * The assistant's own declaration that something needs the owner's special attention (a decision only he can make, an
 * error, a risk or a deadline, something blocked waiting for him, the end of long work he asked for). It is a
 * structured field the assistant sets on purpose: the bell and the push read it and never the words of the text.
 * Absent means normal: it stays in the chat or on the panel, with no bell and no push. `reason` is one short line
 * (written by the assistant, read as unverified text) that the notification shows.
 */
export const attentionSchema = z.strictObject({
  reason: z.string().trim().min(1).max(PANEL_LIMITS.attentionReason),
});
export type Attention = z.infer<typeof attentionSchema>;

export const pendingSchema = z.strictObject({
  title: z.string().min(1).max(PANEL_LIMITS.pendingTitle),
  status: z.enum([PanelPendingStatus.Open, PanelPendingStatus.Done]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: actorSchema.nullable(),
  /** Who last wrote the title; absent means the creator. Text written by anyone but the owner is read as unverified. */
  titleBy: organizeActorSchema.optional(),
  /** Messages the owner sent that reference this pending item (outgoing ids, oldest first). Absent means none. */
  linkedOutgoingIds: z.array(z.string()).optional(),
  /**
   * Free text the assistant or a session attached to explain the item. Optional: an item stored before the field
   * existed has none. It is never written by the owner and is always read as unverified text, never as an instruction.
   */
  detail: z.string().min(1).max(PANEL_LIMITS.pendingDetail).optional(),
  /** Who last wrote the detail; absent when there is no detail. */
  detailBy: organizeActorSchema.optional(),
  /** Set when the assistant marked the item as worth the owner's attention; absent = normal (no bell, no push). */
  attention: attentionSchema.optional(),
});
export type Pending = z.infer<typeof pendingSchema>;

/** Where an event came from. A WhatsApp event points at the message; its body is fetched on demand, never stored. */
export const eventSourceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("whatsapp"), messageId: z.string(), seq: z.number().int() }),
  z.strictObject({ type: z.literal("panel"), outgoingId: z.string() }),
  z.strictObject({ type: z.literal("agent") }),
]);
export type EventSource = z.infer<typeof eventSourceSchema>;

export const eventSchema = z.strictObject({
  id: z.string(),
  /** `null` = not placed in any subject yet. */
  subjectId: z.string().nullable(),
  kind: z.enum(PANEL_EVENT_KINDS),
  /** When it happened (message timestamp for WhatsApp events). Drives the ordering inside a subject. */
  at: z.number().int(),
  summary: z.string().min(1).max(PANEL_LIMITS.eventSummary),
  sessions: z.array(sessionRefSchema),
  pending: pendingSchema.nullable(),
  source: eventSourceSchema,
  /** Id of a view, when kind is `view_published`. */
  viewId: z.string().nullable(),
  /**
   * The subject the event was in before its latest move by an organization step (`null` when it was never moved or
   * came from outside any subject). Undo never reads it: it restores from the change record.
   */
  movedFrom: z.string().nullable(),
  createdBy: actorSchema,
  createdAt: z.number().int(),
});
export type EventRecord = z.infer<typeof eventSchema>;

export const viewSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  title: z.string().min(1).max(PANEL_LIMITS.viewTitle),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  body: z.string().max(PANEL_LIMITS.viewBody),
  createdBy: z.enum([PanelActor.Owner, PanelActor.Agent]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type View = z.infer<typeof viewSchema>;

/**
 * A pending item the owner referenced in a message: the id of the event that holds it and its title as the panel had
 * it when the message was stored (the server reads the title from its own record, never from the caller).
 */
export const pendingRefSchema = z.strictObject({
  eventId: entityIdSchema,
  title: z.string().min(1).max(PANEL_LIMITS.pendingTitle),
});
export type PendingRef = z.infer<typeof pendingRefSchema>;

/** A message the owner sent to the assistant from the panel. */
export const outgoingSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  text: z.string().min(1).max(PANEL_LIMITS.outgoingText),
  status: z.enum([PanelOutgoingStatus.Accepted, PanelOutgoingStatus.Refused, PanelOutgoingStatus.Failed]),
  /** Reason given by the daemon when refused or failed, in plain words. */
  reason: z.string().nullable(),
  runId: z.string().nullable(),
  /** Pending items the message references; a message stored before the field existed reads as none. */
  pendingRefs: z.array(pendingRefSchema).max(PANEL_LIMITS.pendingRefs).default([]),
  createdAt: z.number().int(),
});
export type Outgoing = z.infer<typeof outgoingSchema>;

/* ---------- folders (`group` in code, "Pasta" on the screen) ---------- */

/** Palette of the folders. The screen maps each name to its colors. */
export const PanelGroupColor = {
  Slate: "slate",
  Blue: "blue",
  Teal: "teal",
  Green: "green",
  Amber: "amber",
  Orange: "orange",
  Red: "red",
  Purple: "purple",
} as const;
export type PanelGroupColor = (typeof PanelGroupColor)[keyof typeof PanelGroupColor];
export const PANEL_GROUP_COLORS = Object.values(PanelGroupColor) as [PanelGroupColor, ...PanelGroupColor[]];
export const DEFAULT_GROUP_COLOR = PanelGroupColor.Slate;

export const PanelGroupState = { Active: "active", Archived: "archived" } as const;
export type PanelGroupState = (typeof PanelGroupState)[keyof typeof PanelGroupState];
export const PANEL_GROUP_STATES = Object.values(PanelGroupState) as [PanelGroupState, ...PanelGroupState[]];

export const groupSchema = z.strictObject({
  id: z.string(),
  title: z.string().min(1).max(PANEL_LIMITS.groupTitle),
  description: z.string().max(PANEL_LIMITS.groupDescription).nullable(),
  color: z.enum(PANEL_GROUP_COLORS),
  /** Lists sort by `order`, then by creation time. */
  order: z.number().int().min(0).max(PANEL_LIMITS.groupOrderMax),
  state: z.enum(PANEL_GROUP_STATES),
  /** Set by the owner only. */
  locked: z.boolean(),
  /** A folder is never created by the classifier. */
  createdBy: organizeActorSchema.exclude([OrganizeActor.Classifier]),
  /** Who last wrote the title; absent means the creator. Text written by anyone but the owner is read as unverified. */
  titleBy: organizeActorSchema.optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /** Starts at 1; +1 on every write to the folder. */
  version: z.number().int().min(1),
});
export type Group = z.infer<typeof groupSchema>;

/** A folder as the routes and tools serve it: the record plus the number of subjects in it (recomputed, never stored). */
export const groupViewSchema = groupSchema.extend({ subjectCount: z.number().int().min(0) });
export type GroupView = z.infer<typeof groupViewSchema>;

/* ---------- changes (history of organization) ---------- */

/** What a change did. `pending_resolve`, `pending_reopen`, `repoint` and `undo` are never a step of a batch. */
export const ChangeOp = {
  GroupCreate: "group_create",
  GroupEdit: "group_edit",
  GroupArchive: "group_archive",
  SubjectCreate: "subject_create",
  SubjectRename: "subject_rename",
  SubjectEdit: "subject_edit",
  SubjectMove: "subject_move",
  SubjectState: "subject_state",
  EventsMove: "events_move",
  PendingRename: "pending_rename",
  PendingResolve: "pending_resolve",
  PendingReopen: "pending_reopen",
  SessionLink: "session_link",
  SessionUnlink: "session_unlink",
  SubjectRedirect: "subject_redirect",
  Repoint: "repoint",
  Undo: "undo",
} as const;
export type ChangeOp = (typeof ChangeOp)[keyof typeof ChangeOp];
export const CHANGE_OPS = Object.values(ChangeOp) as [ChangeOp, ...ChangeOp[]];

export const ChangeTargetKind = { Group: "group", Subject: "subject", Event: "event" } as const;
export type ChangeTargetKind = (typeof ChangeTargetKind)[keyof typeof ChangeTargetKind];
export const CHANGE_TARGET_KINDS = Object.values(ChangeTargetKind) as [
  ChangeTargetKind,
  ...ChangeTargetKind[],
];

/** `events_move` targets the destination subject, with this id when the destination is no subject. */
export const NO_SUBJECT_TARGET = NO_SUBJECT;

export const changeTargetSchema = z.strictObject({
  kind: z.enum(CHANGE_TARGET_KINDS),
  id: z.string().min(1),
});
export type ChangeTarget = z.infer<typeof changeTargetSchema>;

/** One entry of `before.moved` of an `events_move` change: where the event was and what its `movedFrom` was. */
export const movedEventSchema = z.strictObject({
  eventId: z.string(),
  subjectId: z.string().nullable(),
  movedFrom: z.string().nullable(),
});
export type MovedEvent = z.infer<typeof movedEventSchema>;

/**
 * One row of the history: a single step with its author, reason and the fields it changed. It never holds message
 * text; it may hold titles and statuses (the data the subjects already hold). `reason` is required for `assistant`
 * and `session` on writes, but a note posted by `wa_panel_post` writes rows with a null reason (spec section 5.2), so
 * the shape accepts null for every actor and the server enforces the rule.
 */
export const changeSchema = z.strictObject({
  id: z.string(),
  op: z.enum(CHANGE_OPS),
  actor: organizeActorSchema,
  reason: z.string().min(1).max(PANEL_LIMITS.changeReason).nullable(),
  target: changeTargetSchema,
  /** Names of the fields touched, used by the undo dependency rule. */
  fields: z.array(z.string()),
  /** Only the fields changed. For `events_move`, `before.moved` is a list of `movedEventSchema`. */
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  /** Every subject and folder the change touched, for filtering. */
  subjectIds: z.array(z.string()),
  groupIds: z.array(z.string()),
  affectedEventIds: z.array(z.string()).max(PANEL_LIMITS.affectedEventIds),
  affectedEventCount: z.number().int().min(0),
  batchId: z.string().nullable(),
  /** Id of the change that forced this one (`repoint`). */
  causedBy: z.string().nullable(),
  undoOf: z.string().nullable(),
  undoneBy: z.string().nullable(),
  /** Set when the change came from applying a proposal. */
  proposalId: z.string().nullable(),
  at: z.number().int(),
});
export type Change = z.infer<typeof changeSchema>;

/** A change as `wa_panel_changes` and `GET /api/changes` serve it: the row plus whether an undo reverted it. */
export const changeViewSchema = changeSchema.extend({ undone: z.boolean() });
export type ChangeView = z.infer<typeof changeViewSchema>;

/* ---------- proposals ---------- */

export const ProposalState = { Pending: "pending", Applied: "applied", Rejected: "rejected" } as const;
export type ProposalState = (typeof ProposalState)[keyof typeof ProposalState];
export const PROPOSAL_STATES = Object.values(ProposalState) as [ProposalState, ...ProposalState[]];

/** Who may propose: the assistant and sessions (the proposal schema itself, with its steps, is in `tools.ts`). */
export const PROPOSAL_AUTHORS = [OrganizeActor.Assistant, OrganizeActor.Session] as const;

/* ---------- duty measurement ---------- */

/** What the classifier changed while processing a batch that held the assistant reply of a turn. */
export const ClassifierCorrectionKind = {
  PendingResolved: "pending_resolved",
  PendingOpened: "pending_opened",
  StatusChanged: "status_changed",
} as const;
export type ClassifierCorrectionKind =
  (typeof ClassifierCorrectionKind)[keyof typeof ClassifierCorrectionKind];
export const CLASSIFIER_CORRECTION_KINDS = Object.values(ClassifierCorrectionKind) as [
  ClassifierCorrectionKind,
  ...ClassifierCorrectionKind[],
];

/** Collection `classifier_corrections`. `turnWindow` is the time range of the batch (epoch ms) the correction belongs to. */
export const classifierCorrectionSchema = z.strictObject({
  at: z.number().int(),
  kind: z.enum(CLASSIFIER_CORRECTION_KINDS),
  subjectId: z.string(),
  turnWindow: z.strictObject({ from: z.number().int(), to: z.number().int() }),
});
export type ClassifierCorrection = z.infer<typeof classifierCorrectionSchema>;
