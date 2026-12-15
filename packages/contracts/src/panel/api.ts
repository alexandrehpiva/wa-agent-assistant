/**
 * HTTP API of the panel (routes under `/api`, JSON bodies, errors as `{ error: { code, message } }`): the request
 * bodies the panel validates and the responses it serves. Two readers use it:
 *
 * - the panel serves the strict records of `domain.ts` and validates request bodies with the schemas below;
 * - the assistant reads the responses with the tolerant schemas below (`panel*Schema`): unknown fields are dropped,
 *   limits are not re-checked and `kind` is any string, so a newer panel can add to a record without breaking an
 *   older assistant. The type checks at the end of this file make a field removed or renamed in the strict
 *   record stop compiling here, instead of failing at run time on the other side.
 */
import { z } from "zod";
import {
  type ChangeView,
  changeViewSchema,
  type EventRecord,
  entityIdSchema,
  type GroupView,
  groupViewSchema,
  NOTE_EVENT_KIND,
  type Outgoing,
  organizeActorSchema,
  PANEL_CHANGE_LIMIT,
  PANEL_EVENT_KINDS,
  PANEL_GROUP_COLORS,
  PANEL_GROUP_STATES,
  PANEL_LIMITS,
  PANEL_SIMILAR_LIMIT,
  PANEL_SUBJECT_LIMIT,
  PanelActor,
  PanelEventFilter,
  PanelGroupState,
  PanelViewFormat,
  SETTABLE_SUBJECT_STATES,
  SUBJECT_STATES,
  type Subject,
  sessionRefSchema,
  subjectSchema,
  type View,
} from "./domain.js";
import { errorVariants, PANEL_ERROR_CODES, PanelErrorCode, StepName } from "./errors.js";
import {
  batchResponseSchema,
  expectedVersionSchema,
  organizeStepBodySchemas,
  proposalSchema,
  proposalStaleDetailsSchema,
  proposalStateFilterSchema,
  reasonSchema,
} from "./tools.js";

/** What the panel answers on an error. The message is free text for logs, not for the owner's screen. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.enum(PANEL_ERROR_CODES),
    message: z.string(),
    /** Per code, see `typedApiErrorSchema`. */
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

const errorMessage = z.string();

/**
 * The error envelope with `details` typed by `code`. The codes of section 4 carry their details; every other code
 * carries at most what a failed batch adds (`stepIndex`, `tool`). A reader branches on `code` and `details.rule`.
 */
export const typedApiErrorSchema = z.object({
  error: z.discriminatedUnion("code", [
    ...errorVariants({ message: errorMessage }),
    z.object({
      code: z.literal(PanelErrorCode.ProposalStale),
      message: errorMessage,
      details: proposalStaleDetailsSchema,
    }),
  ]),
});
export type TypedApiError = z.infer<typeof typedApiErrorSchema>;

/** Error shape the assistant reads: the code stays a plain string so an unknown code does not hide the message. */
export const panelErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  /** `CONTRACT_VERSION` of the panel: lets the assistant notice a panel built against another contract. */
  contractVersion: z.string(),
  daemon: z.object({ reachable: z.boolean(), state: z.string().nullable() }),
  ingest: z.object({
    lastSeq: z.number().int().nullable(),
    lastBatchAt: z.number().int().nullable(),
    lastError: z.string().nullable(),
    backfilled: z.boolean(),
  }),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
/** The assistant only needs to know the panel answers. */
export const panelHealthSchema = healthResponseSchema.pick({ ok: true });

export const eventFilterSchema = z.enum([
  PanelEventFilter.All,
  PanelEventFilter.PendingOpen,
  PanelEventFilter.PendingDone,
]);

/* ---------- request bodies (validated by the panel) ---------- */

/**
 * `PATCH /api/subjects/:id` (owner): each field present is its own change, all in one batch. `reason` defaults to null
 * and `expectedVersion` is checked against the subject (S-07). Only `title` and `state` existed before panel v2.
 */
export const subjectPatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle).optional(),
    state: z.enum(SETTABLE_SUBJECT_STATES).optional(),
    status: z.string().trim().max(PANEL_LIMITS.subjectStatus).optional(),
    description: z.string().trim().max(PANEL_LIMITS.subjectDescription).nullable().optional(),
    /** A folder id to move into it, `null` to take it out. */
    groupId: entityIdSchema.nullable().optional(),
    locked: z.boolean().optional(),
    expectedVersion: expectedVersionSchema.optional(),
    reason: reasonSchema.optional(),
  })
  .refine(
    (p) =>
      p.title !== undefined ||
      p.state !== undefined ||
      p.status !== undefined ||
      p.description !== undefined ||
      p.groupId !== undefined ||
      p.locked !== undefined,
    "nothing to change",
  );

/** A pending item the owner references when asking: only the id of its event. */
export const pendingRefInputSchema = z.strictObject({ eventId: entityIdSchema });
export type PendingRefInput = z.infer<typeof pendingRefInputSchema>;

export const askBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(PANEL_LIMITS.outgoingText),
  subjectId: z.string().nullable().optional(),
  /**
   * Pending items to reference, by event id. The server checks each one and stores the title from its own record;
   * a title sent by the caller is not accepted. Repeated ids count once.
   */
  pendingRefs: z.array(pendingRefInputSchema).max(PANEL_LIMITS.pendingRefs).default([]),
});

/** What the assistant (agent token) may post: a note or a pending item, into a subject by id or by new title. */
export const agentEventBodySchema = z
  .strictObject({
    subjectId: z.string().optional(),
    newSubjectTitle: z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle).optional(),
    kind: z.enum(PANEL_EVENT_KINDS).default(NOTE_EVENT_KIND),
    summary: z.string().trim().min(1).max(PANEL_LIMITS.eventSummary),
    pendingTitle: z.string().trim().min(1).max(PANEL_LIMITS.pendingTitle).optional(),
    /** Free text that explains the pending item (up to `PANEL_LIMITS.pendingDetail`); only with `pendingTitle`. */
    pendingDetail: z.string().trim().min(1).max(PANEL_LIMITS.pendingDetail).optional(),
    /** Why this pending item deserves the owner's special attention (bell and push); only with `pendingTitle`. */
    pendingAttention: z.string().trim().min(1).max(PANEL_LIMITS.attentionReason).optional(),
    sessions: z.array(sessionRefSchema).max(10).default([]),
    subjectStatus: z.string().trim().min(1).max(PANEL_LIMITS.subjectStatus).optional(),
  })
  .refine((b) => (b.subjectId === undefined) !== (b.newSubjectTitle === undefined), {
    message: "give exactly one of subjectId or newSubjectTitle",
  })
  .refine((b) => b.pendingDetail === undefined || b.pendingTitle !== undefined, {
    message: "pendingDetail needs pendingTitle",
  })
  .refine((b) => b.pendingAttention === undefined || b.pendingTitle !== undefined, {
    message: "pendingAttention needs pendingTitle",
  });

export const viewBodySchema = z.strictObject({
  subjectId: z.string().nullable().default(null),
  title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  body: z.string().min(1).max(PANEL_LIMITS.viewBody),
});

export const viewUpdateSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle).optional(),
    body: z.string().min(1).max(PANEL_LIMITS.viewBody).optional(),
  })
  .refine((p) => p.title !== undefined || p.body !== undefined, "nothing to change");

/* ---------- responses read by the assistant (tolerant) ---------- */

const id = z.string().min(1).max(128);
const actor = z.enum([PanelActor.Classifier, PanelActor.Owner, PanelActor.Agent]);
const sessionRef = z.object({ code: z.string(), name: z.string().nullable() });

export const panelSubjectSchema = z.object({
  id,
  title: z.string(),
  status: z.string(),
  state: z.enum(SUBJECT_STATES),
  sessions: z.array(sessionRef),
  openPendingCount: z.number().int(),
  lastActivityAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  createdBy: actor,
  // Added by panel v2: an older panel does not send them, so they read as the defaults of a subject that was never organized.
  groupId: id.nullable().default(null),
  locked: z.boolean().default(false),
  description: z.string().nullable().default(null),
  mergedInto: id.nullable().default(null),
  version: z.number().int().default(1),
  /** Who last wrote the title (absent: the creator). Added after the first v2 contract; an older panel omits it. */
  titleBy: organizeActorSchema.optional(),
});
export type PanelSubject = z.infer<typeof panelSubjectSchema>;

const panelPendingSchema = z.object({
  title: z.string(),
  status: z.enum(["open", "done"]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: actor.nullable(),
  titleBy: organizeActorSchema.optional(),
  linkedOutgoingIds: z.array(z.string()).optional(),
  /** Text the assistant or a session attached to the item: never written by the owner, always unverified. */
  detail: z.string().optional(),
  detailBy: organizeActorSchema.optional(),
});

const panelEventSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("whatsapp"), messageId: z.string(), seq: z.number().int() }),
  z.object({ type: z.literal("panel"), outgoingId: z.string() }),
  z.object({ type: z.literal("agent") }),
]);

export const panelEventSchema = z.object({
  id,
  subjectId: id.nullable(),
  kind: z.string(),
  at: z.number().int(),
  summary: z.string(),
  sessions: z.array(sessionRef),
  pending: panelPendingSchema.nullable(),
  source: panelEventSourceSchema,
  viewId: id.nullable(),
  movedFrom: id.nullable().default(null),
  createdBy: actor,
  createdAt: z.number().int(),
});
export type PanelEvent = z.infer<typeof panelEventSchema>;

export const panelViewSchema = z.object({
  id,
  subjectId: id.nullable(),
  title: z.string(),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type PanelView = z.infer<typeof panelViewSchema>;

export const subjectsResponseSchema = z.object({ subjects: z.array(panelSubjectSchema) });
export const subjectResponseSchema = z.object({ subject: panelSubjectSchema });
export const eventsResponseSchema = z.object({
  events: z.array(panelEventSchema),
  /** With a concrete subject id: the subject itself (the destination, when a tombstone was followed). */
  subject: panelSubjectSchema.optional(),
  /** The tombstone id that was followed to the destination (S-17). */
  redirectedFrom: id.optional(),
});
export const eventResponseSchema = z.object({ event: panelEventSchema });
/**
 * Answer of resolve and reopen: the event, and the id of the change the call recorded (`null` when the item was
 * already in the asked state and nothing was written). The screen undoes the change by that id.
 */
export const pendingStatusResponseSchema = eventResponseSchema.extend({
  changeId: id.nullable().default(null),
});
export type PendingStatusResponse = z.infer<typeof pendingStatusResponseSchema>;
export const viewPublishResponseSchema = z.object({ view: panelViewSchema, event: panelEventSchema });
export const viewResponseSchema = z.object({ view: panelViewSchema });

/* ---------- organization: folders, detail, compare, similar, history, proposals ---------- */

const nullableId = id.nullable();

/** A folder as the assistant reads it (tolerant). `subjectCount` is recomputed by the server, never stored. */
export const panelGroupSchema = z.object({
  id,
  title: z.string(),
  description: z.string().nullable().default(null),
  color: z.string(),
  order: z.number().int(),
  state: z.string(),
  locked: z.boolean().default(false),
  subjectCount: z.number().int().default(0),
  version: z.number().int().default(1),
  /** Who created the folder and who last wrote its title; both are absent from an older panel. */
  createdBy: organizeActorSchema.optional(),
  titleBy: organizeActorSchema.optional(),
});
export type PanelGroup = z.infer<typeof panelGroupSchema>;

/** `GET /api/groups`. */
export const groupsResponseSchema = z.object({ groups: z.array(groupViewSchema) });
export const panelGroupsResponseSchema = z.object({ groups: z.array(panelGroupSchema) });

/** `POST /api/groups` body: the input of `group_create` (the `reason` is optional for the owner). */
export const groupCreateBodySchema = organizeStepBodySchemas[StepName.GroupCreate];

const groupPatchCommon = {
  expectedVersion: expectedVersionSchema.optional(),
  reason: reasonSchema.optional(),
};
const groupTitleValue = z.string().trim().min(1).max(PANEL_LIMITS.groupTitle);
const groupDescriptionValue = z.string().trim().max(PANEL_LIMITS.groupDescription).nullable();

/**
 * `PATCH /api/groups/:id` body (owner): one `field` and its `value`. Beside the four fields of `group_edit` it accepts
 * `locked` (boolean) and `state` (`active` or `archived`: archiving follows S-12, and reactivating is the owner's).
 */
export const groupPatchBodySchema = z.discriminatedUnion("field", [
  z.strictObject({ field: z.literal("title"), value: groupTitleValue, ...groupPatchCommon }),
  z.strictObject({ field: z.literal("description"), value: groupDescriptionValue, ...groupPatchCommon }),
  z.strictObject({ field: z.literal("color"), value: z.enum(PANEL_GROUP_COLORS), ...groupPatchCommon }),
  z.strictObject({
    field: z.literal("order"),
    value: z.number().int().min(0).max(PANEL_LIMITS.groupOrderMax),
    ...groupPatchCommon,
  }),
  z.strictObject({ field: z.literal("locked"), value: z.boolean(), ...groupPatchCommon }),
  z.strictObject({
    field: z.literal("state"),
    value: z.enum([PanelGroupState.Active, PanelGroupState.Archived]),
    ...groupPatchCommon,
  }),
]);
export type GroupPatchBody = z.infer<typeof groupPatchBodySchema>;

/** `POST /api/groups` and `PATCH /api/groups/:id`. */
export const groupWriteResponseSchema = z.object({ group: groupViewSchema, change: changeViewSchema });
export type GroupWriteResponse = z.infer<typeof groupWriteResponseSchema>;

/** `PATCH /api/subjects/:id`: the subject afterwards and one change per field, written in one batch. */
export const subjectPatchResponseSchema = z.object({
  subject: subjectSchema,
  changes: z.array(changeViewSchema),
});
export type SubjectPatchResponse = z.infer<typeof subjectPatchResponseSchema>;

/** `PATCH /api/events/:id` body: the destination subject (`null` takes the event out of every subject); goes through `events_move`. */
export const eventMoveBodySchema = z.strictObject({ subjectId: entityIdSchema.nullable() });

/** `GET /api/subjects/:id/detail`, the `wa_panel_subject_get` output as the panel serves it. A tombstone returns itself. */
export const subjectDetailSchema = z.object({
  subject: panelSubjectSchema,
  group: z
    .object({
      id,
      title: z.string(),
      titleBy: organizeActorSchema.optional(),
      createdBy: organizeActorSchema.optional(),
    })
    .nullable(),
  sessions: z.array(sessionRef),
  eventCounts: z.object({
    byKind: z.record(z.string(), z.number().int()),
    total: z.number().int(),
    pendingOpen: z.number().int(),
    pendingDone: z.number().int(),
  }),
  firstActivityAt: z.number().int().nullable(),
  lastActivityAt: z.number().int(),
  /** Ids of the tombstones that point at this subject. */
  tombstones: z.array(id),
  version: z.number().int(),
  locked: z.boolean(),
});
export type SubjectDetail = z.infer<typeof subjectDetailSchema>;

const compareSideSchema = z.object({
  id,
  title: z.string(),
  status: z.string(),
  groupId: nullableId,
  state: z.enum(SUBJECT_STATES),
  locked: z.boolean(),
  /** Codes of the linked sessions. */
  sessions: z.array(z.string()),
  eventCountsByKind: z.record(z.string(), z.number().int()),
  pendingOpen: z.number().int(),
  firstActivityAt: z.number().int().nullable(),
  lastActivityAt: z.number().int(),
});

/** `GET /api/compare`: the signals of two subjects side by side. It has no verdict field and never will. */
export const compareResponseSchema = z.object({
  a: compareSideSchema,
  b: compareSideSchema,
  shared: z.object({
    sessions: z.array(z.string()),
    sessionsOnlyA: z.array(z.string()),
    sessionsOnlyB: z.array(z.string()),
    /** 0 when the two periods of activity are disjoint. */
    activityOverlapMs: z.number().int().min(0),
    /** 0 when they overlap. */
    gapMs: z.number().int().min(0),
    sharedSourceMessageIds: z.array(z.string()).max(PANEL_LIMITS.compareSharedMessages),
  }),
});
export type CompareResponse = z.infer<typeof compareResponseSchema>;

/**
 * The structural signals of a similar-subject candidate. `titleTokenOverlap` is the Jaccard overlap of the title tokens
 * (lower case, accents removed, split on non-alphanumeric characters, tokens under 3 characters dropped). With `text`
 * only `titleTokenOverlap` is present.
 */
export const similarSignalsSchema = z.object({
  titleTokenOverlap: z.number().min(0).max(1),
  sharedSessions: z.array(z.string()).optional(),
  activityOverlapMs: z.number().int().min(0).optional(),
  gapMs: z.number().int().min(0).optional(),
});

/** `GET /api/similar`: candidates ordered by overlap, then shared sessions, then recency. No score and no verdict. */
export const similarResponseSchema = z.object({
  candidates: z.array(z.object({ subjectId: id, title: z.string(), signals: similarSignalsSchema })),
});
export type SimilarResponse = z.infer<typeof similarResponseSchema>;

/** `GET /api/changes`. */
export const changesResponseSchema = z.object({ changes: z.array(changeViewSchema) });

/** A change as the assistant reads it (tolerant: a newer panel may add an operation or an actor). */
export const panelChangeViewSchema = z.object({
  id,
  op: z.string(),
  actor: z.string(),
  reason: z.string().nullable(),
  target: z.object({ kind: z.string(), id: z.string() }),
  fields: z.array(z.string()),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  subjectIds: z.array(z.string()),
  groupIds: z.array(z.string()),
  affectedEventIds: z.array(z.string()),
  affectedEventCount: z.number().int(),
  batchId: nullableId,
  causedBy: nullableId,
  undoOf: nullableId,
  undoneBy: nullableId,
  proposalId: nullableId,
  at: z.number().int(),
  undone: z.boolean(),
});
export type PanelChangeView = z.infer<typeof panelChangeViewSchema>;
export const panelChangesResponseSchema = z.object({ changes: z.array(panelChangeViewSchema) });

/** `GET /api/proposals`. */
export const proposalsResponseSchema = z.object({ proposals: z.array(proposalSchema) });
/** `POST /api/proposals` (agent) and `POST /api/proposals/:id/reject`. */
export const proposalResponseSchema = z.object({ proposal: proposalSchema });

/** The batch a proposal's apply answers with: the same as `POST /api/organize/batch`. */
export const proposalApplyResponseSchema = batchResponseSchema;

/* ---------- query strings of the GET routes (values arrive as strings) ---------- */

const queryInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
/** `true` or `false`. */
const queryBoolean = z.enum(["true", "false"]);

export const groupsQuerySchema = z.strictObject({ state: z.enum(PANEL_GROUP_STATES).optional() });

export const subjectsQuerySchema = z.strictObject({
  state: z.enum(SUBJECT_STATES).optional(),
  /** A folder id or `none`. */
  groupId: entityIdSchema.optional(),
  includeRedirects: queryBoolean.optional(),
  limit: queryInt(1, PANEL_SUBJECT_LIMIT.max).optional(),
});

/** `GET /api/events`: the existing query plus `kinds` (comma separated), `from` and `to`. */
export const eventsQuerySchema = z.strictObject({
  subjectId: entityIdSchema.optional(),
  filter: z
    .enum([PanelEventFilter.All, PanelEventFilter.PendingOpen, PanelEventFilter.PendingDone])
    .optional(),
  kinds: z
    .string()
    .refine(
      (value) => value.split(",").every((kind) => (PANEL_EVENT_KINDS as readonly string[]).includes(kind)),
      {
        message: "kinds must be a comma separated list of event kinds",
      },
    )
    .optional(),
  from: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  to: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  limit: queryInt(1, 200).optional(),
  before: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  beforeId: entityIdSchema.optional(),
});

export const compareQuerySchema = z.strictObject({ a: entityIdSchema, b: entityIdSchema });

/** `GET /api/similar`: exactly one of `subjectId` or `text`. */
export const similarQuerySchema = z.union([
  z.strictObject({ subjectId: entityIdSchema, limit: queryInt(1, PANEL_SIMILAR_LIMIT.max).optional() }),
  z.strictObject({
    text: z.string().trim().min(1).max(200),
    limit: queryInt(1, PANEL_SIMILAR_LIMIT.max).optional(),
  }),
]);

export const changesQuerySchema = z.strictObject({
  subjectId: entityIdSchema.optional(),
  groupId: entityIdSchema.optional(),
  batchId: entityIdSchema.optional(),
  /** One change by id: the undo notice of a single change reads it this way. */
  changeId: entityIdSchema.optional(),
  actor: organizeActorSchema.optional(),
  since: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  until: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  limit: queryInt(1, PANEL_CHANGE_LIMIT.max).optional(),
  before: queryInt(0, Number.MAX_SAFE_INTEGER).optional(),
  includeUndone: queryBoolean.optional(),
});

export const proposalsQuerySchema = z.strictObject({ state: proposalStateFilterSchema.optional() });

/* ---------- bus (`/api/stream`, event name `STREAM_EVENT`) ---------- */

/**
 * The payload of a `change` notice. `subject`, `event`, `view` and `ingest` are the existing notices; `group`,
 * `organize` (a `batchId` for a batch, a `changeId` for a single change), `proposal` and `notification` are new. A notice carries only
 * ids: the screen reads the data again.
 */
export const panelChangeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subject"), subjectId: z.string() }),
  z.object({ type: z.literal("event"), eventId: z.string(), subjectId: z.string().nullable() }),
  z.object({ type: z.literal("view"), viewId: z.string(), subjectId: z.string().nullable() }),
  z.object({ type: z.literal("ingest") }),
  z.object({ type: z.literal("group"), groupId: z.string() }),
  z
    .object({ type: z.literal("organize"), batchId: z.string().optional(), changeId: z.string().optional() })
    .refine((notice) => (notice.batchId === undefined) !== (notice.changeId === undefined), {
      message: "give exactly one of batchId or changeId",
    }),
  z.object({ type: z.literal("proposal"), proposalId: z.string() }),
  z.object({ type: z.literal("notification"), notificationId: z.string() }),
]);
export type PanelChange = z.infer<typeof panelChangeSchema>;

/* ---------- duty measurement (`GET /api/health/duty`) ---------- */

export const DUTY_WEEKS = { default: 4, max: 26 } as const;

export const dutyQuerySchema = z.strictObject({ weeks: queryInt(1, DUTY_WEEKS.max).optional() });

/**
 * One week of the measurement of the panel duty. A turn "changed something" when it called a panel write or control
 * tool or has a classifier correction; `correctionRate` is the turns with a correction divided by the turns that changed
 * something (`null` when none did). The initial target is below 10% and it blocks nothing.
 */
export const dutyWeekSchema = z.object({
  /** Epoch ms of the start of the week. */
  weekStart: z.number().int(),
  turns: z.number().int().min(0),
  turnsWithPanelWrite: z.number().int().min(0),
  turnsWithChange: z.number().int().min(0),
  classifierCorrections: z.number().int().min(0),
  correctionRate: z.number().min(0).max(1).nullable(),
});
export type DutyWeek = z.infer<typeof dutyWeekSchema>;
export const dutyResponseSchema = z.object({ weeks: z.array(dutyWeekSchema) });
export type DutyResponse = z.infer<typeof dutyResponseSchema>;

/* ---------- responses of the owner-only routes (types only: the panel web UI is the reader) ---------- */

/** One message of the self chat as the UI shows it on demand. `text` is untrusted: render as plain text. */
export interface MessageView {
  messageId: string;
  at: number;
  kind: string;
  text: string | null;
  /** True for the message the event points at. */
  focus: boolean;
}

export interface AskResponse {
  outgoing: Outgoing;
  event: EventRecord;
}

/** Name of the SSE event on `/api/stream`; its payload is the panel's change notice. */
export const STREAM_EVENT = "change";

/* ---------- compile-time checks: what the panel serves must be readable by the tolerant schemas ---------- */

type Assert<Served extends Read, Read> = Served;
export type CheckSubject = Assert<Subject, PanelSubject>;
export type CheckEvent = Assert<EventRecord, PanelEvent>;
// The list route leaves the body of a view out.
export type CheckView = Assert<Omit<View, "body">, PanelView>;
export type CheckGroup = Assert<GroupView, PanelGroup>;
export type CheckChange = Assert<ChangeView, PanelChangeView>;
