import type {
  BatchResponse,
  Proposal,
  ProposalApplyBody,
  ProposalState,
  ProposeInput,
} from "@wa-agent/contracts";
import type { OrganizeActor } from "../contracts/domain.js";
import { applyProposal, createProposal, listProposals, rejectProposal } from "../organize/proposals.js";
import type { ActionContext } from "./context.js";
import { publishOutcomes } from "./notices.js";

const noticeOf = (proposal: Proposal) => ({ type: "proposal", proposalId: proposal.id }) as const;

export const proposalsOf = (context: ActionContext, state: ProposalState | undefined): Promise<Proposal[]> =>
  listProposals(context.organize, state);

/** `POST /api/proposals` (`wa_panel_propose`): stores the batch and its preview; nothing else changes. */
export async function propose(
  context: ActionContext,
  input: ProposeInput,
  actor: Extract<OrganizeActor, "assistant" | "session">,
): Promise<Proposal> {
  const proposal = await createProposal(context.organize, { actor, now: context.now }, input);
  context.bus.publish(noticeOf(proposal));
  return proposal;
}

/** `POST /api/proposals/:id/apply` (owner): the kept steps as one batch; the answer is the batch response. */
export async function applyProposalAction(
  context: ActionContext,
  proposalId: string,
  body: ProposalApplyBody,
): Promise<BatchResponse> {
  const applied = await applyProposal(
    context.organize,
    { now: context.now },
    proposalId,
    body.skipSteps ?? [],
  );
  publishOutcomes(context, applied.outcomes, { batchId: applied.batchId });
  context.bus.publish(noticeOf(applied.proposal));
  return applied.response;
}

/** `POST /api/proposals/:id/reject` (owner). */
export async function rejectProposalAction(context: ActionContext, proposalId: string): Promise<Proposal> {
  const proposal = await rejectProposal(context.organize, { now: context.now }, proposalId);
  context.bus.publish(noticeOf(proposal));
  return proposal;
}
