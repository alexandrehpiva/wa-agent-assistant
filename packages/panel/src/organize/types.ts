/**
 * Types of the step executor. One step runs against `OrganizeData` (a transaction, or plain reads in a preview of the
 * rules), writes its change rows through `StepContext.record` and returns what it did. The batch of slice S1b calls
 * the same executor once per step in one transaction, resolving `{ ref }` ids first and turning the created ids into
 * `preview:<as>` ids in a dry run; an undo writes its `undo` rows with `record` too.
 */
import type { OrganizeStepBody, StepEffect } from "@wa-agent/contracts";
import type { ChangeRecord, ChangeTarget, OrganizeActor, StepName } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";

export interface StepEnv {
  actor: OrganizeActor;
  /** The reason of the change rows; null for the owner's default and for the rows a note writes. */
  reason: string | null;
  /** Shared by the steps of one batch. */
  batchId: string | null;
  /** Set when the steps come from applying a proposal. */
  proposalId: string | null;
  now: () => number;
  /**
   * A note (`wa_panel_post`) writes rows with no reason, so S-02 does not apply to it. Every other write by the
   * assistant or a session needs a reason.
   */
  reasonOptional?: boolean;
  /**
   * When the thing the step records happened, when that is not now: the time of a message. A created subject is as
   * active as that, and a resolved pending item is done at that time. The rows are always written with `now()`.
   */
  occurredAt?: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The input of a step with every id already resolved (no `{ ref }`), without `reason` and `expectedVersion`. */
export type StepInput<S extends StepName> = DistributiveOmit<
  OrganizeStepBody<S>,
  "reason" | "expectedVersion"
>;

/** Steps only the owner can run: lock or unlock, and reactivate a folder. They are not among the 13 tool steps. */
export const OwnerStepName = {
  SubjectLock: "subject_lock",
  GroupLock: "group_lock",
  GroupReactivate: "group_reactivate",
} as const;
export type OwnerStepName = (typeof OwnerStepName)[keyof typeof OwnerStepName];

export interface OwnerStepInputs {
  subject_lock: { subjectId: string; locked: boolean };
  group_lock: { groupId: string; locked: boolean };
  group_reactivate: { groupId: string };
}

export type StepRequest = {
  [S in StepName]: { tool: S; input: StepInput<S>; expectedVersion?: number | undefined };
}[StepName];

export type OwnerStepRequest = {
  [S in OwnerStepName]: { tool: S; input: OwnerStepInputs[S]; expectedVersion?: number | undefined };
}[OwnerStepName];

export type AnyStepRequest = StepRequest | OwnerStepRequest;

/** Every subject and folder a step touched (for notices and for the totals of a batch). */
export interface Touched {
  subjectIds: string[];
  groupIds: string[];
}

export interface StepOutcome {
  /** The rows written, the main one first (a redirect writes its `repoint` rows after it). */
  changes: ChangeRecord[];
  effect: StepEffect;
  touched: Touched;
}

/** What a handler returns; the executor adds the rows. */
export interface HandlerResult {
  effect: StepEffect;
  touched: Touched;
}

export interface ChangeDraft {
  op: ChangeRecord["op"];
  target: ChangeTarget;
  fields: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  subjectIds: string[];
  groupIds: string[];
  affectedEventIds?: string[];
  affectedEventCount?: number;
  causedBy?: string | null;
  /** The change this row reverts (`undo` rows only). */
  undoOf?: string | null;
}

export interface StepContext extends StepEnv {
  data: OrganizeData;
  /** Writes one change row with the author, reason, batch and proposal of the environment. */
  record(draft: ChangeDraft): Promise<ChangeRecord>;
}

export type StepHandler<I> = (
  context: StepContext,
  input: I,
  expectedVersion: number | undefined,
) => Promise<HandlerResult>;
