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
]);

export const leavesScreenStale = (error: unknown): boolean =>
  error instanceof ApiRequestError && STALE_CODES.has(error.code);

/** The message the owner reads for a failed write. It is product text: the code and the server message never show. */
export function organizeErrorMessage(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return messages.generic;
  switch (error.code) {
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
    case PanelErrorCode.RuleViolation: {
      const rule = error.details.rule;
      return (typeof rule === "string" ? RULE_MESSAGES[rule] : undefined) ?? messages.rule;
    }
    default:
      return messages.generic;
  }
}
