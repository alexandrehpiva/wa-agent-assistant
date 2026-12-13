/**
 * Error codes of the panel and the `details` each one carries. The envelope is `{ error: { code, message, details? } }`:
 * `message` is for people reading logs, callers branch on `code` and, for `rule_violation`, on `details.rule`. The
 * details schemas are tolerant (unknown fields are dropped) so a newer panel can add to them.
 */
import { z } from "zod";
import { CHANGE_OPS, CHANGE_TARGET_KINDS } from "./domain.js";

/** Error codes of the panel. */
export const PanelErrorCode = {
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  InvalidInput: "invalid_input",
  DaemonUnavailable: "daemon_unavailable",
  Internal: "internal",
  /** 409: the target is locked by the owner. */
  Locked: "locked",
  /** 409: `expectedVersion` is not the current version of the target. */
  VersionConflict: "version_conflict",
  /** 422: a rule of the server refuses the step; `details.rule` says which. */
  RuleViolation: "rule_violation",
  /** 409: a later change that is not undone touches the same target. */
  UndoBlocked: "undo_blocked",
  /** 429: the hourly step limit, the pending proposal limit or the authenticator gate pause. */
  RateLimited: "rate_limited",
  /** 409: applying a proposal found a step that is no longer valid for a reason other than a lock; carries the new preview. */
  ProposalStale: "proposal_stale",
  /** 403: the authenticator code was wrong; `details.attemptsLeft` says how many tries remain. */
  GateDenied: "gate_denied",
  /** 410: the held configuration change expired (10 minutes) or was cancelled. */
  ConfirmationExpired: "confirmation_expired",
} as const;
export type PanelErrorCode = (typeof PanelErrorCode)[keyof typeof PanelErrorCode];
export const PANEL_ERROR_CODES = Object.values(PanelErrorCode) as [PanelErrorCode, ...PanelErrorCode[]];

/** HTTP status of each code. */
export const PANEL_ERROR_STATUS: Readonly<Record<PanelErrorCode, number>> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_input: 400,
  daemon_unavailable: 503,
  internal: 500,
  locked: 409,
  version_conflict: 409,
  rule_violation: 422,
  undo_blocked: 409,
  rate_limited: 429,
  proposal_stale: 409,
  gate_denied: 403,
  confirmation_expired: 410,
};

/** The rules of the server that answer `rule_violation` (`details.rule`). */
export const RuleCode = {
  TombstoneNotEmpty: "tombstone_not_empty",
  DestinationInvalid: "destination_invalid",
  GroupNotEmpty: "group_not_empty",
  GroupArchived: "group_archived",
  SubjectNotLive: "subject_not_live",
  NoChange: "no_change",
  UnknownReference: "unknown_reference",
  DuplicateAlias: "duplicate_alias",
  UndoOfUndo: "undo_of_undo",
} as const;
export type RuleCode = (typeof RuleCode)[keyof typeof RuleCode];
export const RULE_CODES = Object.values(RuleCode) as [RuleCode, ...RuleCode[]];

/** The step names of a batch (the 13 atomic writes). Defined here because a failed batch names the step in its error. */
export const StepName = {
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
  SessionLink: "session_link",
  SessionUnlink: "session_unlink",
  SubjectRedirect: "subject_redirect",
} as const;
export type StepName = (typeof StepName)[keyof typeof StepName];
export const STEP_NAMES = Object.values(StepName) as [StepName, ...StepName[]];

/** What a failed batch adds to the details of the code of the failing step (zero-based index). */
const batchFailureShape = {
  stepIndex: z.number().int().min(0).optional(),
  tool: z.enum(STEP_NAMES).optional(),
};

const targetKind = z.enum(CHANGE_TARGET_KINDS);

export const lockedDetailsSchema = z.object({ targetKind, targetId: z.string(), ...batchFailureShape });

/** `settings` is the target of a stale `expectedVersion` on the Settings routes; its id is the scope (`assistant` or `panel`). */
const conflictTargetKind = z.enum([...CHANGE_TARGET_KINDS, "settings"]);
const versionToken = z.union([z.number().int(), z.string().min(1)]);
export const versionConflictDetailsSchema = z.object({
  targetKind: conflictTargetKind,
  targetId: z.string(),
  expectedVersion: versionToken,
  currentVersion: versionToken,
  ...batchFailureShape,
});

export const ruleViolationDetailsSchema = z.object({
  rule: z.enum(RULE_CODES),
  targetKind: targetKind.optional(),
  targetId: z.string().optional(),
  ...batchFailureShape,
});

/** A later change that is not undone and blocks the undo. */
export const blockedByEntrySchema = z.object({
  changeId: z.string(),
  op: z.enum(CHANGE_OPS),
  targetKind,
  targetId: z.string(),
});
export type BlockedByEntry = z.infer<typeof blockedByEntrySchema>;

export const undoBlockedDetailsSchema = z.object({
  blockedBy: z.array(blockedByEntrySchema),
  ...batchFailureShape,
});

export const rateLimitedDetailsSchema = z.object({
  limit: z.number().int().min(0),
  windowSec: z.number().int().min(0),
  retryAfterSec: z.number().int().min(0),
  ...batchFailureShape,
});

export const gateDeniedDetailsSchema = z.object({ attemptsLeft: z.number().int().min(0) });

/** Details of the codes that have none of their own: only what a failed batch adds. */
export const batchFailureDetailsSchema = z.object(batchFailureShape);
export type BatchFailureDetails = z.infer<typeof batchFailureDetailsSchema>;

export type LockedDetails = z.infer<typeof lockedDetailsSchema>;
export type VersionConflictDetails = z.infer<typeof versionConflictDetailsSchema>;
export type RuleViolationDetails = z.infer<typeof ruleViolationDetailsSchema>;
export type UndoBlockedDetails = z.infer<typeof undoBlockedDetailsSchema>;
export type RateLimitedDetails = z.infer<typeof rateLimitedDetailsSchema>;
export type GateDeniedDetails = z.infer<typeof gateDeniedDetailsSchema>;

/**
 * The `details` schema of each code. `proposal_stale` is defined in `tools.ts` (its details hold a batch preview), so
 * it is not in this table; use `typedApiErrorSchema` in `api.ts` for the full envelope.
 */
export const ERROR_DETAILS_SCHEMAS = {
  [PanelErrorCode.Locked]: lockedDetailsSchema,
  [PanelErrorCode.VersionConflict]: versionConflictDetailsSchema,
  [PanelErrorCode.RuleViolation]: ruleViolationDetailsSchema,
  [PanelErrorCode.UndoBlocked]: undoBlockedDetailsSchema,
  [PanelErrorCode.RateLimited]: rateLimitedDetailsSchema,
  [PanelErrorCode.GateDenied]: gateDeniedDetailsSchema,
} as const;

/**
 * The variants of an error, one per code, each with its typed `details` plus the fields in `extra` (the envelope adds
 * `message`; a batch step error adds nothing). `proposal_stale` is not here: its details hold a batch preview, which is
 * defined later, so `api.ts` adds that variant.
 */
export function errorVariants<E extends z.ZodRawShape>(extra: E) {
  const plain = (code: PanelErrorCode) =>
    z.object({ code: z.literal(code), details: batchFailureDetailsSchema.optional(), ...extra });
  return [
    z.object({ code: z.literal(PanelErrorCode.Locked), details: lockedDetailsSchema, ...extra }),
    z.object({
      code: z.literal(PanelErrorCode.VersionConflict),
      details: versionConflictDetailsSchema,
      ...extra,
    }),
    z.object({
      code: z.literal(PanelErrorCode.RuleViolation),
      details: ruleViolationDetailsSchema,
      ...extra,
    }),
    z.object({ code: z.literal(PanelErrorCode.UndoBlocked), details: undoBlockedDetailsSchema, ...extra }),
    z.object({ code: z.literal(PanelErrorCode.RateLimited), details: rateLimitedDetailsSchema, ...extra }),
    z.object({ code: z.literal(PanelErrorCode.GateDenied), details: gateDeniedDetailsSchema, ...extra }),
    plain(PanelErrorCode.Unauthorized),
    plain(PanelErrorCode.Forbidden),
    plain(PanelErrorCode.NotFound),
    plain(PanelErrorCode.InvalidInput),
    plain(PanelErrorCode.DaemonUnavailable),
    plain(PanelErrorCode.Internal),
    plain(PanelErrorCode.ConfirmationExpired),
  ] as const;
}
