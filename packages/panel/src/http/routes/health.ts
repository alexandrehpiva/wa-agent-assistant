import { dutyQuerySchema } from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";

export function healthRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/health", { config: { access: "public" } }, async () => actions.health());

  // The measurement of the assistant's panel duty: the owner's screen only, the agent token never reads it.
  app.get("/api/health/duty", { config: { access: ["owner"] } }, async (request) =>
    actions.duty(dutyQuerySchema.parse(request.query).weeks),
  );
}
