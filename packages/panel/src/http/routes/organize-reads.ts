import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";
import { changesQuerySchema, compareQuerySchema, similarQuerySchema } from "../../contracts/api.js";

/** `GET /api/compare`, `/api/similar` and `/api/changes` (owner and agent). */
export function organizeReadRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/compare", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { a, b } = compareQuerySchema.parse(request.query);
    return actions.compare(a, b);
  });

  app.get("/api/similar", { config: { access: ["owner", "agent"] } }, async (request) =>
    actions.similar(similarQuerySchema.parse(request.query)),
  );

  app.get("/api/changes", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { includeUndone, ...query } = changesQuerySchema.parse(request.query);
    return {
      changes: await actions.listChanges({
        ...query,
        ...(includeUndone === undefined ? {} : { includeUndone: includeUndone === "true" }),
      }),
    };
  });
}
