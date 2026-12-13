import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { eventMoveBodySchema, eventsQuerySchema } from "../../contracts/api.js";
import type { EventKind } from "../../contracts/domain.js";
import { NO_SUBJECT } from "../../contracts/domain.js";
import { organizeActorOf } from "../parse.js";

const DEFAULT_LIST_LIMIT = 100;
const idParams = z.object({ id: z.string().min(1) });
const messageQuery = z.object({
  before: z.coerce.number().int().min(0).max(10).default(3),
  after: z.coerce.number().int().min(0).max(10).default(3),
});

export function eventRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/events", { config: { access: ["owner", "agent"] } }, async (request) => {
    const query = eventsQuerySchema.parse(request.query);
    return actions.listEvents({
      ...(query.subjectId === undefined
        ? {}
        : { subjectId: query.subjectId === NO_SUBJECT ? null : query.subjectId }),
      filter: query.filter ?? "all",
      ...(query.kinds === undefined ? {} : { kinds: query.kinds.split(",") as EventKind[] }),
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
      limit: query.limit ?? DEFAULT_LIST_LIMIT,
      ...(query.before === undefined ? {} : { before: query.before }),
      ...(query.before === undefined || query.beforeId === undefined ? {} : { beforeId: query.beforeId }),
    });
  });

  app.post("/api/events/:id/resolve", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return actions.resolvePending(id, organizeActorOf(request));
  });

  app.post("/api/events/:id/reopen", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return actions.reopenPending(id, organizeActorOf(request));
  });

  app.get("/api/events/:id/pending-context", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { context: await actions.pendingContext(id) };
  });

  app.patch("/api/events/:id", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const { subjectId } = eventMoveBodySchema.parse(request.body);
    return { event: await actions.moveEvent(id, subjectId) };
  });

  app.get("/api/events/:id/message", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const { before, after } = messageQuery.parse(request.query);
    return { messages: await actions.messageOf(id, before, after) };
  });
}
