import { PanelErrorCode, RuleCode } from "@wa-agent/contracts";
import { ApiRequestError, NETWORK_ERROR } from "../../api/errors.js";
import { t } from "../../i18n/pt-BR.js";

const messages = t.organization.errors;

const RULE_MESSAGES: Readonly<Record<string, string>> = {
  [RuleCode.GroupNotEmpty]: messages.groupNotEmpty,
  [RuleCode.GroupArchived]: messages.groupArchived,
  [RuleCode.SubjectNotLive]: messages.subjectNotLive,
  [RuleCode.NoChange]: messages.noChange,
  [RuleCode.TombstoneNotEmpty]: messages.tombstoneNotEmpty,
  [RuleCode.DestinationInvalid]: messages.destinationInvalid,
  [RuleCode.UndoOfUndo]: messages.undoOfUndo,
};

/** Codes after which the data on screen is probably stale: the screen reads it again. */
const STALE_CODES: ReadonlySet<string> = new Set([
  PanelErrorCode.VersionConflict,
  PanelErrorCode.NotFound,
  PanelErrorCode.UndoBlocked,
  PanelErrorCode.RuleViolation,
  PanelErrorCode.ProposalStale,
]);

export const leavesScreenStale = (error: unknown): boolean =>
  error instanceof ApiRequestError && STALE_CODES.has(error.code);

/**
 * The message for an error code and its details: what a failed write answers, and what a refused step of a preview
 * carries. Product text only: the code and the server message never show.
 */
export function messageForCode(code: string, details: Readonly<Record<string, unknown>>): string {
  switch (code) {
    case NETWORK_ERROR:
      return messages.network;
    case PanelErrorCode.NotFound:
      return messages.notFound;
    case PanelErrorCode.Forbidden:
      return messages.forbidden;
    case PanelErrorCode.Locked:
      return messages.locked;
    case PanelErrorCode.VersionConflict:
      return messages.versionConflict;
    case PanelErrorCode.RateLimited:
      return messages.rateLimited;
    case PanelErrorCode.InvalidInput:
      return messages.invalidInput;
    case PanelErrorCode.UndoBlocked:
      return messages.undoBlocked;
    case PanelErrorCode.ProposalStale:
      return messages.proposalStale;
    case PanelErrorCode.RuleViolation: {
      const rule = details.rule;
      return (typeof rule === "string" ? RULE_MESSAGES[rule] : undefined) ?? messages.rule;
    }
    default:
      return messages.generic;
  }
}

/**
 * What a refused undo says when the generic message would mislead: undoing the creation of a subject that already holds
 * messages (no later change is left to undo first). `undefined` for every other failure.
 */
export function undoErrorMessage(error: unknown): string | undefined {
  if (
    error instanceof ApiRequestError &&
    error.code === PanelErrorCode.RuleViolation &&
    error.details.rule === RuleCode.TombstoneNotEmpty
  ) {
    return messages.undoSubjectHasMessages;
  }
  return undefined;
}

/** The message the owner reads for a failed write. */
export function organizeErrorMessage(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return messages.generic;
  return messageForCode(error.code, error.details);
}
