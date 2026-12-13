import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";
import { agentEventBodySchema } from "../../contracts/api.js";
import { OrganizeActor } from "../../contracts/domain.js";
import { organizeActorOf } from "../parse.js";

export function agentRoutes(app: FastifyInstance, actions: Actions): void {
  app.post("/api/agent/events", { config: { access: ["agent"] } }, async (request) => {
    const body = agentEventBodySchema.parse(request.body);
    const author = organizeActorOf(request);
    const { event, redirectedFrom } = await actions.agentPostEvent(
      body,
      author === OrganizeActor.Assistant ? OrganizeActor.Assistant : OrganizeActor.Session,
    );
    return { event, ...(redirectedFrom === null ? {} : { redirectedFrom }) };
  });
}
