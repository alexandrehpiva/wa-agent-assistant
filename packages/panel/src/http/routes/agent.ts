import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";
import { agentEventBodySchema } from "../../contracts/api.js";

export function agentRoutes(app: FastifyInstance, actions: Actions): void {
  app.post("/api/agent/events", { config: { access: ["agent"] } }, async (request) => {
    const body = agentEventBodySchema.parse(request.body);
    return { event: await actions.agentPostEvent(body) };
  });
}
