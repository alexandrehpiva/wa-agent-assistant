import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { viewBodySchema, viewUpdateSchema } from "../../contracts/api.js";
import { limitQuery, NO_SUBJECT, roleOf } from "../parse.js";

const listQuery = z.object({ subjectId: z.string().min(1).optional(), limit: limitQuery(100) });
const idParams = z.object({ id: z.string().min(1) });

export function viewRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/views", { config: { access: ["owner", "agent"] } }, async (request) => {
    const query = listQuery.parse(request.query);
    const subjectId = query.subjectId === NO_SUBJECT ? null : query.subjectId;
    return {
      views: await actions.listViews({
        ...(subjectId === undefined ? {} : { subjectId }),
        limit: query.limit,
      }),
    };
  });

  app.get("/api/views/:id", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { view: await actions.getView(id) };
  });

  app.post("/api/views", { config: { access: ["owner", "agent"] } }, async (request) => {
    const body = viewBodySchema.parse(request.body);
    return actions.createView(body, roleOf(request));
  });

  app.put("/api/views/:id", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const patch = viewUpdateSchema.parse(request.body);
    return { view: await actions.updateView(id, patch) };
  });
}
