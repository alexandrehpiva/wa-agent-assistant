import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";

export function healthRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/health", { config: { access: "public" } }, async () => actions.health());
}
