import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { proposalApplyBodySchema, proposalsQuerySchema, proposeInputSchema } from "../../contracts/api.js";
import { OrganizeActor } from "../../contracts/domain.js";
import { organizeActorOf } from "../parse.js";

const idParams = z.object({ id: z.string().min(1) });

/**
 * The proposals of the assistant: it proposes and reads them (agent), the owner reads, applies and rejects them. The
 * agent token never applies or rejects.
 */
export function proposalRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/proposals", { config: { access: ["owner", "agent"] } }, async (request) => ({
    proposals: await actions.listProposals(proposalsQuerySchema.parse(request.query).state),
  }));

  app.post("/api/proposals", { config: { access: ["agent"] } }, async (request) => {
    const author = organizeActorOf(request);
    return {
      proposal: await actions.propose(
        proposeInputSchema.parse(request.body),
        author === OrganizeActor.Assistant ? OrganizeActor.Assistant : OrganizeActor.Session,
      ),
    };
  });

  app.post("/api/proposals/:id/apply", { config: { access: ["owner"] } }, async (request) =>
    actions.applyProposal(
      idParams.parse(request.params).id,
      proposalApplyBodySchema.parse(request.body ?? {}),
    ),
  );

  app.post("/api/proposals/:id/reject", { config: { access: ["owner"] } }, async (request) => ({
    proposal: await actions.rejectProposal(idParams.parse(request.params).id),
  }));
}
