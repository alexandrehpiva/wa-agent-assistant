import {
  type BatchResponse,
  type BatchStep,
  type Proposal,
  ProposalState,
  type ProposeInput,
} from "@wa-agent/contracts";
import { LIMITS, OrganizeActor } from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeStore } from "../contracts/organize.js";
import { runBatchSteps } from "./batch.js";
import { previewBatch } from "./batch-run.js";
import { notFound, rateLimited } from "./errors.js";
import { citedAliases } from "./refs.js";
import type { StepOutcome } from "./types.js";

export const PROPOSAL_LIST_LIMIT = 200;

/**
 * What an agent that hits the limit of waiting proposals is told to wait. The limit lifts when the owner decides one,
 * which has no schedule, so this is the interval after which asking again can make sense, not a promise. It is also the
 * window the limit is stated over (a count that is not a rate has no window of its own).
 */
export const PROPOSALS_RETRY_AFTER_SEC = 60;

export interface ProposalEnv {
  now: () => number;
}

export interface Applied {
  response: BatchResponse;
  outcomes: StepOutcome[];
  batchId: string;
  proposal: Proposal;
}

/**
 * Stores a batch that changes nothing until the owner applies it. The preview is a dry run as the author, made now,
 * so it marks the steps a lock refuses and the ones that are invalid already; the proposal is stored either way (it
 * "may include steps that would be refused now"). Creating one is no step of the hourly limit (S-09), but at most 30
 * can wait: the transactions that count them take turns on a guard document, so two cannot both see 29.
 */
export async function createProposal(
  store: OrganizeStore,
  env: ProposalEnv & { actor: Extract<OrganizeActor, "assistant" | "session"> },
  input: ProposeInput,
): Promise<Proposal> {
  const { response: preview } = await previewBatch(store, {
    actor: env.actor,
    reason: null,
    now: env.now,
    steps: input.steps,
    dryRun: true,
  });
  return store.transaction(async (data) => {
    await data.guards.serializeProposals();
    if ((await data.proposals.countPending()) >= LIMITS.pendingProposals) {
      throw rateLimited(LIMITS.pendingProposals, PROPOSALS_RETRY_AFTER_SEC, PROPOSALS_RETRY_AFTER_SEC);
    }
    const proposal: Proposal = {
      id: data.newId(),
      title: input.title,
      explanation: input.explanation,
      steps: input.steps,
      preview,
      state: ProposalState.Pending,
      createdBy: env.actor,
      createdAt: env.now(),
      decidedAt: null,
      appliedBatchId: null,
    };
    await data.proposals.insert(proposal);
    return proposal;
  });
}

export function listProposals(store: OrganizeStore, state: ProposalState | undefined): Promise<Proposal[]> {
  return store.read.proposals.list({ ...(state === undefined ? {} : { state }), limit: PROPOSAL_LIST_LIMIT });
}

const alreadyDecided = (): ActionError =>
  new ActionError("invalid_input", "the proposal was already applied or rejected");

const invalidSkip = (message: string, stepIndex: number): ActionError =>
  new ActionError("invalid_input", message, { stepIndex });

/**
 * The steps the owner left out must name steps of the proposal, once each, and no kept step may cite a name that a
 * left-out step would have created (the screen unchecks such steps together; a caller that does not is told which
 * kept step depends on what). Answers `invalid_input`, never `proposal_stale`: nothing about the proposal went stale.
 */
function assertValidSkips(proposal: Proposal, skipSteps: readonly number[]): void {
  const skip = new Set<number>();
  for (const index of skipSteps) {
    if (index >= proposal.steps.length) {
      throw invalidSkip(`step ${index} does not exist: the proposal has ${proposal.steps.length}`, index);
    }
    if (skip.has(index)) throw invalidSkip(`step ${index} is left out more than once`, index);
    skip.add(index);
  }
  const leftOut = new Set(
    [...skip].flatMap((index) => {
      const alias = proposal.steps[index]?.as;
      return alias === undefined ? [] : [alias];
    }),
  );
  for (const [index, step] of proposal.steps.entries()) {
    if (skip.has(index)) continue;
    if (citedAliases(step.input as Record<string, unknown>).some((alias) => leftOut.has(alias))) {
      throw invalidSkip(`step ${index} uses something a step left out would create`, index);
    }
  }
}

/** The steps the owner kept, with the index each had in the list the owner saw, and without the versions. */
function keptSteps(proposal: Proposal, skip: ReadonlySet<number>): { steps: BatchStep[]; indexes: number[] } {
  const steps: BatchStep[] = [];
  const indexes: number[] = [];
  for (const [index, step] of proposal.steps.entries()) {
    if (skip.has(index)) continue;
    // The owner just reviewed the preview: the versions the assistant read then are stale by design.
    const { expectedVersion: _stale, ...kept } = step;
    steps.push(kept as BatchStep);
    indexes.push(index);
  }
  return { steps, indexes };
}

/**
 * The owner applies a proposal, with the steps they unchecked left out, as one batch with the owner as the author
 * (locks and the hourly limit do not stop the owner). The batch and the new state of the proposal commit together, so
 * two applications cannot both happen. A step that no longer holds, for a reason the owner's authority does not
 * override, aborts everything and answers `proposal_stale` with a new preview of what is left.
 */
export async function applyProposal(
  store: OrganizeStore,
  env: ProposalEnv,
  proposalId: string,
  skipSteps: readonly number[],
): Promise<Applied> {
  const existing = await store.read.proposals.get(proposalId);
  if (existing === null) throw notFound("proposal", proposalId);
  if (existing.state !== ProposalState.Pending) throw alreadyDecided();
  assertValidSkips(existing, skipSteps);
  const skip = new Set(skipSteps);
  const call = { actor: OrganizeActor.Owner, reason: null, now: env.now, proposalId };
  try {
    return await store.transaction(async (data) => {
      const proposal = await data.proposals.get(proposalId);
      if (proposal === null) throw notFound("proposal", proposalId);
      if (proposal.state !== ProposalState.Pending) throw alreadyDecided();
      const { steps, indexes } = keptSteps(proposal, skip);
      if (steps.length === 0) throw new ActionError("invalid_input", "no step is left to apply");
      const batchId = data.newId();
      const run = await runBatchSteps(data, { ...call, batchId }, steps, { dryRun: false, indexes });
      const decided = await data.proposals.decide(proposalId, {
        state: ProposalState.Applied,
        at: env.now(),
        appliedBatchId: batchId,
        skippedSteps: [...skip].sort((a, b) => a - b),
      });
      if (decided === null) throw alreadyDecided();
      return { response: { ...run.response, batchId }, outcomes: run.outcomes, batchId, proposal: decided };
    });
  } catch (error) {
    // A step that failed carries its position; the checks of the proposal itself do not.
    if (!(error instanceof ActionError) || typeof error.details?.stepIndex !== "number") throw error;
    const proposal = await store.read.proposals.get(proposalId);
    if (proposal === null) throw error;
    const { steps, indexes } = keptSteps(proposal, skip);
    const { response: preview } = await previewBatch(store, { ...call, steps, dryRun: true, indexes });
    throw new ActionError("proposal_stale", "a step of the proposal no longer holds", {
      ...error.details,
      preview,
    });
  }
}

/** The owner turns a proposal down; nothing else changes. */
export async function rejectProposal(
  store: OrganizeStore,
  env: ProposalEnv,
  proposalId: string,
): Promise<Proposal> {
  return store.transaction(async (data) => {
    const proposal = await data.proposals.get(proposalId);
    if (proposal === null) throw notFound("proposal", proposalId);
    const decided = await data.proposals.decide(proposalId, {
      state: ProposalState.Rejected,
      at: env.now(),
      appliedBatchId: null,
    });
    if (decided === null) throw alreadyDecided();
    return decided;
  });
}
