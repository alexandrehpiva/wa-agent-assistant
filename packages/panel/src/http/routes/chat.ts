/** Chat routes (spec 2.1). Owner cookie only: the guard refuses the agent token, and a write also needs the Origin. */
import {
  CHAT_ROUTES,
  chatApprovalDecisionBodySchema,
  chatGateCodeBodySchema,
  chatIdSchema,
  chatMessagesPostBodySchema,
  chatMessagesQuerySchema,
  chatSearchQuerySchema,
} from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ChatActions } from "../../actions/index.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };
const idParams = z.object({ id: chatIdSchema });
const HTTP_ACCEPTED = 202;

export function chatRoutes(app: FastifyInstance, actions: ChatActions): void {
  app.post(CHAT_ROUTES.messagesPost.path, OWNER_ONLY, async (request, reply) => {
    const result = await actions.send(chatMessagesPostBodySchema.parse(request.body));
    // A resend of a message the assistant already has is a 200 with the same message, not a new acceptance.
    reply.code(result.duplicate ? 200 : HTTP_ACCEPTED);
    return { message: result.message };
  });

  app.get(CHAT_ROUTES.messagesGet.path, OWNER_ONLY, async (request) =>
    actions.history(chatMessagesQuerySchema.parse(request.query)),
  );

  app.get(CHAT_ROUTES.search.path, OWNER_ONLY, async (request) =>
    actions.search(chatSearchQuerySchema.parse(request.query)),
  );

  app.get(CHAT_ROUTES.state.path, OWNER_ONLY, async () => actions.state());

  app.get(CHAT_ROUTES.commands.path, OWNER_ONLY, async () => actions.commands());

  app.post(CHAT_ROUTES.cancel.path, OWNER_ONLY, async () => actions.cancel());

  app.post(CHAT_ROUTES.approvalDecision.path, OWNER_ONLY, async (request) => {
    const { id } = idParams.parse(request.params);
    const { decision } = chatApprovalDecisionBodySchema.parse(request.body);
    return actions.decideApproval(id, decision);
  });

  app.post(CHAT_ROUTES.gateCode.path, OWNER_ONLY, async (request) => {
    const { id } = idParams.parse(request.params);
    const { code } = chatGateCodeBodySchema.parse(request.body);
    return actions.submitGateCode(id, code);
  });

  app.post(CHAT_ROUTES.newConversation.path, OWNER_ONLY, async () => actions.newConversation());
}
