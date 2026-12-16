import { type ChangeTargetKind, RuleCode } from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";

/** Error factories: the code and `details` are the contract's (spec section 4). */
export const locked = (targetKind: ChangeTargetKind, targetId: string): ActionError =>
  new ActionError("locked", `${targetKind} ${targetId} is locked by the owner`, { targetKind, targetId });

export const versionConflict = (
  targetKind: ChangeTargetKind,
  targetId: string,
  expectedVersion: number,
  currentVersion: number,
): ActionError =>
  new ActionError("version_conflict", `${targetKind} ${targetId} changed since it was read`, {
    targetKind,
    targetId,
    expectedVersion,
    currentVersion,
  });

export function ruleViolation(rule: RuleCode, target?: { kind: ChangeTargetKind; id: string }): ActionError {
  return new ActionError("rule_violation", `refused by rule ${rule}`, {
    rule,
    ...(target === undefined ? {} : { targetKind: target.kind, targetId: target.id }),
  });
}

export const noChange = (kind: ChangeTargetKind, id: string): ActionError =>
  ruleViolation(RuleCode.NoChange, { kind, id });

export const rateLimited = (limit: number, windowSec: number, retryAfterSec: number): ActionError =>
  new ActionError("rate_limited", "too many organization steps in the last hour", {
    limit,
    windowSec,
    retryAfterSec,
  });

export const reasonRequired = (): ActionError =>
  new ActionError("invalid_input", "reason: required for the assistant and sessions");

export const notFound = (what: string, id: string): ActionError =>
  new ActionError("not_found", `${what} ${id} was not found`);

export const forbidden = (message: string): ActionError => new ActionError("forbidden", message);
