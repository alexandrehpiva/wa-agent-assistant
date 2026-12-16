/**
 * The tools of the assistant for the panel, as zod schemas: the inputs of the 21 new tools and of the 2 extended ones,
 * the batch (steps, preview, result), undo, proposals, the answers of the writes, and the one table that ties each
 * tool to its RPC name, its MCP name and its panel route.
 *
 * The assistant validates a call with these schemas and the panel validates the HTTP body with the same ones, so a
 * format is written once. What these schemas cannot check is left to the server: that an id exists, that a
 * `{ ref }` points at an earlier step, and every rule of spec section 3.
 *
 * Write answers (S-16) hold only identifiers, numbers and states: no schema here has a free text field, and a test
 * walks the answer schemas to keep it that way. Requests are strict objects (an unknown field is refused); answers
 * are plain objects, so an assistant that reads them drops what a newer panel adds instead of failing.
 */
import { z } from "zod";
import {
  CHANGE_TARGET_KINDS,
  changeViewSchema,
  entityIdSchema,
  NO_SUBJECT,
  organizeActorSchema,
  PANEL_CHANGE_LIMIT,
  PANEL_EVENT_KINDS,
  PANEL_EVENT_LIMIT,
  PANEL_GROUP_COLORS,
  PANEL_GROUP_STATES,
  PANEL_LIMITS,
  PANEL_SIMILAR_LIMIT,
  PANEL_SUBJECT_LIMIT,
  PanelEventFilter,
  PROPOSAL_AUTHORS,
  PROPOSAL_STATES,
  SETTABLE_SUBJECT_STATES,
  SUBJECT_STATES,
} from "./domain.js";
import { batchFailureDetailsSchema, errorVariants, STEP_NAMES, StepName } from "./errors.js";
import { NOTIFICATION_ROUTES, notifyInputSchema } from "./notifications.js";

/* ---------- common pieces ---------- */

/** Why the change is made (1 to 200). Required for the assistant and sessions; optional for the owner's requests. */
export const reasonSchema = z.string().trim().min(1).max(PANEL_LIMITS.changeReason);

/** S-07: when given, must equal the current `version` of the step target. */
export const expectedVersionSchema = z.number().int().min(1);

/** Alias a step gives to what it creates (`as`) and that later steps cite with `{ ref }`. Unique in the batch. */
export const stepAliasSchema = z.string().min(1).max(PANEL_LIMITS.stepAlias);

/** `{ ref: "<as>" }` in place of an id that an earlier step of the same batch creates. */
export const stepRefSchema = z.strictObject({ ref: stepAliasSchema });
export type StepRef = z.infer<typeof stepRefSchema>;

const idOrRef = z.union([entityIdSchema, stepRefSchema]);

const eventIdsSchema = z
  .array(entityIdSchema)
  .min(1)
  .max(PANEL_LIMITS.eventsPerMove)
  .refine((ids) => new Set(ids).size === ids.length, { message: "event ids must be unique" });

const groupTitle = z.string().trim().min(1).max(PANEL_LIMITS.groupTitle);
const groupDescription = z.string().trim().max(PANEL_LIMITS.groupDescription);
const subjectTitle = z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle);
const subjectText = z.string().trim().max(PANEL_LIMITS.subjectStatus);
const subjectDescription = z.string().trim().max(PANEL_LIMITS.subjectDescription);
const groupOrder = z.number().int().min(0).max(PANEL_LIMITS.groupOrderMax);

/**
 * The input of each of the 13 steps, parameterized by the id schemas and by what is added beside the input fields.
 * Called with plain ids and the common fields it gives the tool input; called with ids that also accept `{ ref }`
 * and nothing extra it gives the `input` of a batch step.
 */
function stepInputs<
  Group extends z.ZodType<string | StepRef>,
  Subject extends z.ZodType<string | StepRef>,
  Extra extends z.ZodRawShape,
>(groupRef: Group, subjectRef: Subject, extra: Extra) {
  return {
    [StepName.GroupCreate]: z.strictObject({
      title: groupTitle,
      description: groupDescription.optional(),
      color: z.enum(PANEL_GROUP_COLORS).optional(),
      ...extra,
    }),
    [StepName.GroupEdit]: z.discriminatedUnion("field", [
      z.strictObject({ groupId: groupRef, field: z.literal("title"), value: groupTitle, ...extra }),
      z.strictObject({
        groupId: groupRef,
        field: z.literal("description"),
        value: groupDescription.nullable(),
        ...extra,
      }),
      z.strictObject({
        groupId: groupRef,
        field: z.literal("color"),
        value: z.enum(PANEL_GROUP_COLORS),
        ...extra,
      }),
      z.strictObject({ groupId: groupRef, field: z.literal("order"), value: groupOrder, ...extra }),
    ]),
    [StepName.GroupArchive]: z.strictObject({ groupId: groupRef, ...extra }),
    [StepName.SubjectCreate]: z.strictObject({
      title: subjectTitle,
      groupId: groupRef.optional(),
      status: subjectText.optional(),
      ...extra,
    }),
    [StepName.SubjectRename]: z.strictObject({ subjectId: subjectRef, title: subjectTitle, ...extra }),
    [StepName.SubjectEdit]: z.discriminatedUnion("field", [
      z.strictObject({ subjectId: subjectRef, field: z.literal("status"), value: subjectText, ...extra }),
      z.strictObject({
        subjectId: subjectRef,
        field: z.literal("description"),
        value: subjectDescription.nullable(),
        ...extra,
      }),
    ]),
    [StepName.SubjectMove]: z.strictObject({ subjectId: subjectRef, groupId: groupRef.nullable(), ...extra }),
    [StepName.SubjectState]: z.strictObject({
      subjectId: subjectRef,
      state: z.enum(SETTABLE_SUBJECT_STATES),
      ...extra,
    }),
    [StepName.EventsMove]: z.strictObject({
      eventIds: eventIdsSchema,
      toSubjectId: subjectRef.nullable(),
      ...extra,
    }),
    [StepName.PendingRename]: z
      .strictObject({
        eventId: entityIdSchema,
        /** The new title. Optional since the detail can be updated alone. */
        title: z.string().trim().min(1).max(PANEL_LIMITS.pendingTitle).optional(),
        /** Free text that explains the item (what the owner is asked to approve, and why); `null` clears it. */
        detail: z.string().trim().min(1).max(PANEL_LIMITS.pendingDetail).nullable().optional(),
        ...extra,
      })
      // The shape is generic (`extra`), so the check reads the two fields through a plain record.
      .refine((input: Record<string, unknown>) => input.title !== undefined || input.detail !== undefined, {
        message: "give a title, a detail or both",
      }),
    [StepName.SessionLink]: z.strictObject({
      subjectId: subjectRef,
      code: z.string().trim().min(1).max(PANEL_LIMITS.sessionCode),
      name: z.string().trim().max(PANEL_LIMITS.sessionName).optional(),
      ...extra,
    }),
    [StepName.SessionUnlink]: z.strictObject({
      subjectId: subjectRef,
      code: z.string().trim().min(1).max(PANEL_LIMITS.sessionCode),
      ...extra,
    }),
    [StepName.SubjectRedirect]: z.strictObject({
      fromSubjectId: subjectRef,
      toSubjectId: subjectRef,
      ...extra,
    }),
  } as const;
}

/** The `input` of each step inside a batch or a proposal: the tool input without `reason` and `expectedVersion`. */
export const stepInputSchemas = stepInputs(idOrRef, idOrRef, {});

/** The input of each of the 13 write tools: the step input plus a required `reason` and an optional `expectedVersion`. */
export const organizeToolInputSchemas = stepInputs(entityIdSchema, entityIdSchema, {
  reason: reasonSchema,
  expectedVersion: expectedVersionSchema.optional(),
});

/** The body of `POST /api/organize/<step>`: as the tool input, but `reason` is optional (the owner's default is null; the server requires it for the agent token). */
export const organizeStepBodySchemas = stepInputs(entityIdSchema, entityIdSchema, {
  reason: reasonSchema.optional(),
  expectedVersion: expectedVersionSchema.optional(),
});

export type OrganizeToolInput<S extends StepName> = z.infer<(typeof organizeToolInputSchemas)[S]>;
export type OrganizeStepBody<S extends StepName> = z.infer<(typeof organizeStepBodySchemas)[S]>;

/* ---------- batch ---------- */

function batchStepOf<S extends StepName>(tool: S) {
  return z.strictObject({
    tool: z.literal(tool),
    input: stepInputSchemas[tool],
    as: stepAliasSchema.optional(),
    expectedVersion: expectedVersionSchema.optional(),
  });
}

/**
 * One step of a batch: `{ tool, input, as?, expectedVersion? }`. `as` is accepted on every step; only
 * `group_create` and `subject_create` produce something a later `{ ref }` can cite (the server refuses a reference to
 * any other step as `unknown_reference`).
 */
export const batchStepSchema = z.discriminatedUnion("tool", [
  batchStepOf(StepName.GroupCreate),
  batchStepOf(StepName.GroupEdit),
  batchStepOf(StepName.GroupArchive),
  batchStepOf(StepName.SubjectCreate),
  batchStepOf(StepName.SubjectRename),
  batchStepOf(StepName.SubjectEdit),
  batchStepOf(StepName.SubjectMove),
  batchStepOf(StepName.SubjectState),
  batchStepOf(StepName.EventsMove),
  batchStepOf(StepName.PendingRename),
  batchStepOf(StepName.SessionLink),
  batchStepOf(StepName.SessionUnlink),
  batchStepOf(StepName.SubjectRedirect),
]);
export type BatchStep = z.infer<typeof batchStepSchema>;

export const batchStepsSchema = z.array(batchStepSchema).min(1).max(PANEL_LIMITS.batchSteps);

/** Input of `wa_panel_batch`: one `reason` for the batch, `dryRun` to preview without applying. */
export const batchToolInputSchema = z.strictObject({
  steps: batchStepsSchema,
  reason: reasonSchema,
  dryRun: z.boolean().optional(),
});
export type BatchToolInput = z.infer<typeof batchToolInputSchema>;

/** Body of `POST /api/organize/batch`: as the tool input, with an optional `reason` (the owner). */
export const batchBodySchema = z.strictObject({
  steps: batchStepsSchema,
  reason: reasonSchema.optional(),
  dryRun: z.boolean().optional(),
});
export type BatchBody = z.infer<typeof batchBodySchema>;

/** Prefix of the ids a preview gives to what a dry run would create: `preview:<as>`. */
export const PREVIEW_ID_PREFIX = "preview:";

export const BatchStepStatus = {
  /** Dry run: the step would be applied. */
  WouldApply: "would_apply",
  /** The step was refused; `error` says why. */
  Refused: "refused",
  /** Dry run: a step before it that it depends on was refused, so it was not evaluated. */
  Skipped: "skipped",
  /** Not a dry run: the step was applied. */
  Applied: "applied",
} as const;
export type BatchStepStatus = (typeof BatchStepStatus)[keyof typeof BatchStepStatus];
export const BATCH_STEP_STATUSES = Object.values(BatchStepStatus) as [BatchStepStatus, ...BatchStepStatus[]];

const targetRefSchema = z.object({ kind: z.enum(CHANGE_TARGET_KINDS), id: z.string() });

/**
 * What a step did or would do, with no stored text: `movedEventIds` for `events_move`, `createdId` for creations, the
 * target and the names of the changed fields (`changed` true) otherwise, `repointed` for a redirect.
 */
export const stepEffectSchema = z.object({
  target: targetRefSchema.optional(),
  createdId: z.string().optional(),
  movedEventIds: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.object({ changed: z.boolean() })).optional(),
  repointed: z.array(z.string()).optional(),
});
export type StepEffect = z.infer<typeof stepEffectSchema>;

/** Why a step was refused: the code and the typed details of section 4 (a message is not carried). */
export const stepErrorSchema = z.discriminatedUnion("code", errorVariants({}));
export type StepError = z.infer<typeof stepErrorSchema>;

export const batchStepResultSchema = z.object({
  index: z.number().int().min(0),
  tool: z.enum(STEP_NAMES),
  status: z.enum(BATCH_STEP_STATUSES),
  effect: stepEffectSchema.nullable(),
  error: stepErrorSchema.nullable(),
  /** Present only when the step was applied: the ids of the change rows it wrote (a redirect may write more than one). */
  changeIds: z.array(z.string()).optional(),
});
export type BatchStepResult = z.infer<typeof batchStepResultSchema>;

export const batchTotalsSubjectSchema = z.object({
  id: z.string(),
  eventCount: z.number().int().min(0),
  openPendingCount: z.number().int().min(0),
  state: z.enum(SUBJECT_STATES),
  groupId: z.string().nullable(),
  mergedInto: z.string().nullable(),
});

/** Final counts of what the batch touched. Ids and numbers only: titles are not echoed. */
export const batchTotalsSchema = z.object({
  subjects: z.array(batchTotalsSubjectSchema),
  groups: z.array(z.object({ id: z.string(), subjectCount: z.number().int().min(0) })),
});

/**
 * Answer of a batch: with `dryRun` it is a 200 even when a step would be refused (`ok` false), with `batchId` null;
 * applied, `ok` is true and `batchId` is the real one. A failed apply is an error envelope, not this shape.
 */
export const batchResponseSchema = z.object({
  dryRun: z.boolean(),
  ok: z.boolean(),
  batchId: z.string().nullable(),
  steps: z.array(batchStepResultSchema),
  totals: batchTotalsSchema,
});
export type BatchResponse = z.infer<typeof batchResponseSchema>;

/* ---------- undo ---------- */

/** Input of `wa_panel_undo`: exactly one of `changeId` or `batchId`. `reason` is optional here (spec 5.3). */
export const undoToolInputSchema = z.union([
  z.strictObject({ changeId: entityIdSchema, reason: reasonSchema.optional() }),
  z.strictObject({ batchId: entityIdSchema, reason: reasonSchema.optional() }),
]);
export type UndoToolInput = z.infer<typeof undoToolInputSchema>;

/** Body of `POST /api/organize/undo`: as the tool input plus `dryRun` (HTTP and owner screen only). */
export const undoBodySchema = z.union([
  z.strictObject({
    changeId: entityIdSchema,
    reason: reasonSchema.optional(),
    dryRun: z.boolean().optional(),
  }),
  z.strictObject({
    batchId: entityIdSchema,
    reason: reasonSchema.optional(),
    dryRun: z.boolean().optional(),
  }),
]);
export type UndoBody = z.infer<typeof undoBodySchema>;

/** A later change that must be undone first (also in `undo_blocked` details). */
export const undoBlockerSchema = z.object({
  changeId: z.string(),
  op: changeViewSchema.shape.op,
  targetKind: z.enum(CHANGE_TARGET_KINDS),
  targetId: z.string(),
});

/** Answer of an undo that was done. */
export const undoDoneSchema = z.object({
  /** The `undo` change rows written. */
  undoChangeIds: z.array(z.string()),
  /** The changes that were reverted (the one asked for and its `causedBy` children, or the whole batch). */
  revertedChangeIds: z.array(z.string()),
});
export type UndoDone = z.infer<typeof undoDoneSchema>;

/** Answer of `dryRun`: whether the undo would be refused, and by what. */
export const undoPreviewSchema = z.object({ ok: z.boolean(), blockedBy: z.array(undoBlockerSchema) });
export type UndoPreview = z.infer<typeof undoPreviewSchema>;

export const undoResponseSchema = z.union([undoDoneSchema, undoPreviewSchema]);
export type UndoResponse = z.infer<typeof undoResponseSchema>;

/* ---------- proposals ---------- */

/** Input of `wa_panel_propose` and body of `POST /api/proposals`. */
export const proposeInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(PANEL_LIMITS.proposalTitle),
  explanation: z.string().trim().min(1).max(PANEL_LIMITS.proposalExplanation),
  steps: batchStepsSchema,
});
export type ProposeInput = z.infer<typeof proposeInputSchema>;

/** A stored batch that changes nothing until the owner applies it. Collection `proposals`. */
export const proposalSchema = z.strictObject({
  id: z.string(),
  title: z.string().min(1).max(PANEL_LIMITS.proposalTitle),
  explanation: z.string().min(1).max(PANEL_LIMITS.proposalExplanation),
  steps: batchStepsSchema,
  /** The dry run made when the proposal was created. */
  preview: batchResponseSchema,
  state: z.enum(PROPOSAL_STATES),
  createdBy: z.enum(PROPOSAL_AUTHORS),
  createdAt: z.number().int(),
  decidedAt: z.number().int().nullable(),
  appliedBatchId: z.string().nullable(),
  /** Indexes of the steps the owner unchecked when applying; absent until the proposal is applied. */
  skippedSteps: z.array(z.number().int().min(0)).optional(),
});
export type Proposal = z.infer<typeof proposalSchema>;

export const proposalStateFilterSchema = z.enum(PROPOSAL_STATES);

/** Body of `POST /api/proposals/:id/apply`: the indexes of the steps the owner unchecked. */
export const proposalApplyBodySchema = z.strictObject({
  skipSteps: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(PANEL_LIMITS.batchSteps - 1),
    )
    .max(PANEL_LIMITS.batchSteps)
    .optional(),
});
export type ProposalApplyBody = z.infer<typeof proposalApplyBodySchema>;

/** What `wa_panel_propose` answers. */
export const proposeToolResponseSchema = z.object({
  proposalId: z.string(),
  preview: batchResponseSchema,
});
export type ProposeToolResponse = z.infer<typeof proposeToolResponseSchema>;

/** Details of `proposal_stale` (409): the new preview, with the steps that would now be refused. */
export const proposalStaleDetailsSchema = z.object({
  preview: batchResponseSchema,
  ...batchFailureDetailsSchema.shape,
});

/* ---------- answers of the write tools ---------- */

/**
 * The target of a write. `version` is the new version of a folder or subject; it is null for an event target
 * (`pending_rename`) and when `events_move` moved events out of every subject (id `none`).
 */
export const writeTargetSchema = z.object({
  kind: z.enum(CHANGE_TARGET_KINDS),
  id: z.string(),
  version: z.number().int().min(1).nullable(),
});
export type WriteTarget = z.infer<typeof writeTargetSchema>;

const writeBase = { changeId: z.string(), target: writeTargetSchema };

/** Answer of a write tool and of `POST /api/organize/<step>`: `{ changeId, target }` plus the extra fields of the step. Identifiers, numbers and states only. */
export const organizeWriteResponseSchema = z.object(writeBase);
export type OrganizeWriteResponse = z.infer<typeof organizeWriteResponseSchema>;

export const eventsMoveResponseSchema = z.object({
  ...writeBase,
  movedEventIds: z.array(z.string()),
  subjects: z.array(
    z.object({
      id: z.string(),
      eventCount: z.number().int().min(0),
      openPendingCount: z.number().int().min(0),
    }),
  ),
});
export type EventsMoveResponse = z.infer<typeof eventsMoveResponseSchema>;

export const subjectRedirectResponseSchema = z.object({
  ...writeBase,
  /** Ids of the tombstones that were re-pointed to the new destination (S-05). */
  repointed: z.array(z.string()),
});
export type SubjectRedirectResponse = z.infer<typeof subjectRedirectResponseSchema>;

/** The answer of each step: the base answer except for the two that add fields. */
export const organizeStepResponseSchemas = {
  [StepName.GroupCreate]: organizeWriteResponseSchema,
  [StepName.GroupEdit]: organizeWriteResponseSchema,
  [StepName.GroupArchive]: organizeWriteResponseSchema,
  [StepName.SubjectCreate]: organizeWriteResponseSchema,
  [StepName.SubjectRename]: organizeWriteResponseSchema,
  [StepName.SubjectEdit]: organizeWriteResponseSchema,
  [StepName.SubjectMove]: organizeWriteResponseSchema,
  [StepName.SubjectState]: organizeWriteResponseSchema,
  [StepName.EventsMove]: eventsMoveResponseSchema,
  [StepName.PendingRename]: organizeWriteResponseSchema,
  [StepName.SessionLink]: organizeWriteResponseSchema,
  [StepName.SessionUnlink]: organizeWriteResponseSchema,
  [StepName.SubjectRedirect]: subjectRedirectResponseSchema,
} as const;

/* ---------- read tools: inputs ---------- */

/** `wa_panel_subjects`, extended: `state` also takes `merged` and `archived`, plus `groupId` and `includeRedirects`. */
export const subjectsToolInputSchema = z.strictObject({
  state: z.enum(SUBJECT_STATES).optional(),
  /** A folder id, or `"none"` for subjects outside any folder. */
  groupId: z.union([entityIdSchema, z.literal(NO_SUBJECT)]).optional(),
  /** Adds tombstones to the default `open` and `closed`. */
  includeRedirects: z.boolean().optional(),
  limit: z.number().int().min(1).max(PANEL_SUBJECT_LIMIT.max).optional(),
});
export type SubjectsToolInput = z.infer<typeof subjectsToolInputSchema>;

/** `wa_panel_events`, extended: `kinds`, `from` and `to`, and `subjectId` may be a tombstone (followed by the server). */
export const eventsToolInputSchema = z.strictObject({
  subjectId: entityIdSchema.optional(),
  filter: z
    .enum([PanelEventFilter.All, PanelEventFilter.PendingOpen, PanelEventFilter.PendingDone])
    .optional(),
  kinds: z.array(z.enum(PANEL_EVENT_KINDS)).min(1).max(PANEL_EVENT_KINDS.length).optional(),
  from: z.number().int().min(0).optional(),
  to: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(PANEL_EVENT_LIMIT.max).optional(),
  before: z.number().int().min(0).optional(),
});
export type EventsToolInput = z.infer<typeof eventsToolInputSchema>;

export const subjectGetToolInputSchema = z.strictObject({ subjectId: entityIdSchema });
export const groupsToolInputSchema = z.strictObject({ state: z.enum(PANEL_GROUP_STATES).optional() });
export const compareToolInputSchema = z.strictObject({
  subjectIdA: entityIdSchema,
  subjectIdB: entityIdSchema,
});

/** Longest `text` `wa_panel_find_similar` takes: it is compared with titles only. */
export const SIMILAR_TEXT_MAX = 200;

/** Exactly one of `subjectId` or `text`. */
export const findSimilarToolInputSchema = z.union([
  z.strictObject({
    subjectId: entityIdSchema,
    limit: z.number().int().min(1).max(PANEL_SIMILAR_LIMIT.max).optional(),
  }),
  z.strictObject({
    text: z.string().trim().min(1).max(SIMILAR_TEXT_MAX),
    limit: z.number().int().min(1).max(PANEL_SIMILAR_LIMIT.max).optional(),
  }),
]);
export type FindSimilarToolInput = z.infer<typeof findSimilarToolInputSchema>;

export const changesToolInputSchema = z.strictObject({
  subjectId: entityIdSchema.optional(),
  groupId: entityIdSchema.optional(),
  batchId: entityIdSchema.optional(),
  actor: organizeActorSchema.optional(),
  since: z.number().int().min(0).optional(),
  until: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(PANEL_CHANGE_LIMIT.max).optional(),
  before: z.number().int().min(0).optional(),
  /** Default true. */
  includeUndone: z.boolean().optional(),
});
export type ChangesToolInput = z.infer<typeof changesToolInputSchema>;

/* ---------- the table of tools ---------- */

export const PanelToolKind = { Read: "read", Write: "write", Control: "control" } as const;
export type PanelToolKind = (typeof PanelToolKind)[keyof typeof PanelToolKind];

export interface PanelToolRoute {
  readonly method: "GET" | "POST" | "PUT" | "PATCH";
  readonly path: string;
}

export interface PanelToolEntry {
  /** MCP tool name, `wa_panel_*`. */
  readonly mcp: string;
  /** RPC route of the assistant module `panel`, `panel*`. */
  readonly rpc: string;
  readonly kind: PanelToolKind;
  /** Step name, for the 13 atomic writes (the `tool` of a batch step). */
  readonly step: StepName | null;
  /** The panel route the tool calls. Path params are written `:name`. */
  readonly route: PanelToolRoute;
  /** `true` for the six tools that existed before panel v2 (their input schemas stay in the assistant module). */
  readonly legacy: boolean;
}

const organizeRoute = (step: StepName): PanelToolRoute => ({
  method: "POST",
  path: `/api/organize/${step.replaceAll("_", "-")}`,
});

function stepEntry(step: StepName, mcp: string, rpc: string): PanelToolEntry {
  return { mcp, rpc, kind: PanelToolKind.Write, step, route: organizeRoute(step), legacy: false };
}

/**
 * Every `wa_panel_*` tool (28: the 6 that existed, 2 of them extended, and the 22 new), with its RPC name, its MCP
 * name, its panel route and, for the 13 atomic writes, its step name. The names are written out, not derived, so a
 * search finds them; a test checks the table against the naming convention, uniqueness and the schemas above.
 */
export const PANEL_TOOLS: readonly PanelToolEntry[] = [
  // Existing (two of them extended).
  {
    mcp: "wa_panel_subjects",
    rpc: "panelSubjects",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/subjects" },
    legacy: true,
  },
  {
    mcp: "wa_panel_events",
    rpc: "panelEvents",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/events" },
    legacy: true,
  },
  {
    mcp: "wa_panel_post",
    rpc: "panelPost",
    kind: "write",
    step: null,
    route: { method: "POST", path: "/api/agent/events" },
    legacy: true,
  },
  {
    mcp: "wa_panel_resolve",
    rpc: "panelResolve",
    kind: "write",
    step: null,
    route: { method: "POST", path: "/api/events/:id/resolve" },
    legacy: true,
  },
  {
    mcp: "wa_panel_view_publish",
    rpc: "panelViewPublish",
    kind: "write",
    step: null,
    route: { method: "POST", path: "/api/views" },
    legacy: true,
  },
  {
    mcp: "wa_panel_view_update",
    rpc: "panelViewUpdate",
    kind: "write",
    step: null,
    route: { method: "PUT", path: "/api/views/:id" },
    legacy: true,
  },
  // Reads (new).
  {
    mcp: "wa_panel_subject_get",
    rpc: "panelSubjectGet",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/subjects/:id/detail" },
    legacy: false,
  },
  {
    mcp: "wa_panel_groups",
    rpc: "panelGroups",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/groups" },
    legacy: false,
  },
  {
    mcp: "wa_panel_compare",
    rpc: "panelCompare",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/compare" },
    legacy: false,
  },
  {
    mcp: "wa_panel_find_similar",
    rpc: "panelFindSimilar",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/similar" },
    legacy: false,
  },
  {
    mcp: "wa_panel_changes",
    rpc: "panelChanges",
    kind: "read",
    step: null,
    route: { method: "GET", path: "/api/changes" },
    legacy: false,
  },
  // Atomic writes (new).
  stepEntry(StepName.GroupCreate, "wa_panel_group_create", "panelGroupCreate"),
  stepEntry(StepName.GroupEdit, "wa_panel_group_edit", "panelGroupEdit"),
  stepEntry(StepName.GroupArchive, "wa_panel_group_archive", "panelGroupArchive"),
  stepEntry(StepName.SubjectCreate, "wa_panel_subject_create", "panelSubjectCreate"),
  stepEntry(StepName.SubjectRename, "wa_panel_subject_rename", "panelSubjectRename"),
  stepEntry(StepName.SubjectEdit, "wa_panel_subject_edit", "panelSubjectEdit"),
  stepEntry(StepName.SubjectMove, "wa_panel_subject_move", "panelSubjectMove"),
  stepEntry(StepName.SubjectState, "wa_panel_subject_state", "panelSubjectState"),
  stepEntry(StepName.EventsMove, "wa_panel_events_move", "panelEventsMove"),
  stepEntry(StepName.PendingRename, "wa_panel_pending_rename", "panelPendingRename"),
  stepEntry(StepName.SessionLink, "wa_panel_session_link", "panelSessionLink"),
  stepEntry(StepName.SessionUnlink, "wa_panel_session_unlink", "panelSessionUnlink"),
  stepEntry(StepName.SubjectRedirect, "wa_panel_subject_redirect", "panelSubjectRedirect"),
  // Controls (new).
  {
    mcp: "wa_panel_batch",
    rpc: "panelBatch",
    kind: "control",
    step: null,
    route: { method: "POST", path: "/api/organize/batch" },
    legacy: false,
  },
  {
    mcp: "wa_panel_undo",
    rpc: "panelUndo",
    kind: "control",
    step: null,
    route: { method: "POST", path: "/api/organize/undo" },
    legacy: false,
  },
  {
    mcp: "wa_panel_propose",
    rpc: "panelPropose",
    kind: "control",
    step: null,
    route: { method: "POST", path: "/api/proposals" },
    legacy: false,
  },
  // Direct notification to the owner's bell and push (new). A control: it stores a notification and never changes a subject.
  {
    mcp: "wa_panel_notify",
    rpc: "panelNotify",
    kind: "control",
    step: null,
    route: NOTIFICATION_ROUTES.create,
    legacy: false,
  },
];

/** Tools the assistant, sessions, MCP clients and the CLI may call. Tier T0 in the approvals table (panel only, reversible). */
export const PANEL_TOOL_ACTORS = ["cli", "mcp", "assistant", "session"] as const;
/** Profiles that expose the read tools, and those that expose the writes and controls. */
export const PANEL_READ_PROFILES = ["full", "readonly", "assistant"] as const;
export const PANEL_WRITE_PROFILES = ["full", "assistant"] as const;

/** Step name -> { rpc, mcp, route path } for the 13 atomic writes (`/api/organize/<dash-case>`). */
export const STEP_TOOLS: Readonly<Record<StepName, { rpc: string; mcp: string; route: string }>> =
  Object.fromEntries(
    PANEL_TOOLS.flatMap((tool) =>
      tool.step === null ? [] : [[tool.step, { rpc: tool.rpc, mcp: tool.mcp, route: tool.route.path }]],
    ),
  ) as Record<StepName, { rpc: string; mcp: string; route: string }>;

/** Input schema of each new tool (and of the two extended ones), by MCP name. The six legacy inputs stay in the assistant module. */
export const PANEL_TOOL_INPUT_SCHEMAS = {
  wa_panel_subjects: subjectsToolInputSchema,
  wa_panel_events: eventsToolInputSchema,
  wa_panel_subject_get: subjectGetToolInputSchema,
  wa_panel_groups: groupsToolInputSchema,
  wa_panel_compare: compareToolInputSchema,
  wa_panel_find_similar: findSimilarToolInputSchema,
  wa_panel_changes: changesToolInputSchema,
  wa_panel_group_create: organizeToolInputSchemas[StepName.GroupCreate],
  wa_panel_group_edit: organizeToolInputSchemas[StepName.GroupEdit],
  wa_panel_group_archive: organizeToolInputSchemas[StepName.GroupArchive],
  wa_panel_subject_create: organizeToolInputSchemas[StepName.SubjectCreate],
  wa_panel_subject_rename: organizeToolInputSchemas[StepName.SubjectRename],
  wa_panel_subject_edit: organizeToolInputSchemas[StepName.SubjectEdit],
  wa_panel_subject_move: organizeToolInputSchemas[StepName.SubjectMove],
  wa_panel_subject_state: organizeToolInputSchemas[StepName.SubjectState],
  wa_panel_events_move: organizeToolInputSchemas[StepName.EventsMove],
  wa_panel_pending_rename: organizeToolInputSchemas[StepName.PendingRename],
  wa_panel_session_link: organizeToolInputSchemas[StepName.SessionLink],
  wa_panel_session_unlink: organizeToolInputSchemas[StepName.SessionUnlink],
  wa_panel_subject_redirect: organizeToolInputSchemas[StepName.SubjectRedirect],
  wa_panel_batch: batchToolInputSchema,
  wa_panel_undo: undoToolInputSchema,
  wa_panel_propose: proposeInputSchema,
  wa_panel_notify: notifyInputSchema,
} as const;
