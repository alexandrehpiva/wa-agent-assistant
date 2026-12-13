import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { eventFilterSchema } from "../../contracts/api.js";
import { limitQuery, NO_SUBJECT, roleOf } from "../parse.js";

const listQuery = z.object({
  subjectId: z.string().min(1).optional(),
  filter: eventFilterSchema.default("all"),
  limit: limitQuery(100),
  before: z.coerce.number().int().optional(),
  beforeId: z.string().min(1).max(64).optional(),
});
const idParams = z.object({ id: z.string().min(1) });
const moveBody = z.strictObject({ subjectId: z.string().min(1).nullable() });
const messageQuery = z.object({
  before: z.coerce.number().int().min(0).max(10).default(3),
  after: z.coerce.number().int().min(0).max(10).default(3),
});

export function eventRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/events", { config: { access: ["owner", "agent"] } }, async (request) => {
    const query = listQuery.parse(request.query);
    const events = await actions.listEvents({
      ...(query.subjectId === undefined
        ? {}
        : { subjectId: query.subjectId === NO_SUBJECT ? null : query.subjectId }),
      filter: query.filter,
      limit: query.limit,
      ...(query.before === undefined ? {} : { before: query.before }),
      ...(query.before === undefined || query.beforeId === undefined ? {} : { beforeId: query.beforeId }),
    });
    return { events };
  });

  app.post("/api/events/:id/resolve", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { event: await actions.resolvePending(id, roleOf(request)) };
  });

  app.post("/api/events/:id/reopen", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { event: await actions.reopenPending(id, "owner") };
  });

  app.patch("/api/events/:id", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const { subjectId } = moveBody.parse(request.body);
    return { event: await actions.moveEvent(id, subjectId) };
  });

  app.get("/api/events/:id/message", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const { before, after } = messageQuery.parse(request.query);
    return { messages: await actions.messageOf(id, before, after) };
  });
}
