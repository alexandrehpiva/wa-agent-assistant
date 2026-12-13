import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";
import { askBodySchema } from "../../contracts/api.js";

export function assistantRoutes(app: FastifyInstance, actions: Actions): void {
  app.post("/api/assistant/messages", { config: { access: ["owner"] } }, async (request) => {
    const body = askBodySchema.parse(request.body);
    return actions.askAssistant(body.text, body.subjectId ?? null, body.pendingRefs);
  });
}
