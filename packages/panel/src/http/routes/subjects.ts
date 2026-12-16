import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { subjectPatchSchema, subjectsQuerySchema } from "../../contracts/api.js";

const idParams = z.object({ id: z.string().min(1) });
const DEFAULT_LIST_LIMIT = 200;

export function subjectRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/subjects", { config: { access: ["owner", "agent"] } }, async (request) => {
    const query = subjectsQuerySchema.parse(request.query);
    return {
      subjects: await actions.listSubjects({
        ...(query.state === undefined ? {} : { state: query.state }),
        ...(query.groupId === undefined ? {} : { groupId: query.groupId }),
        includeRedirects: query.includeRedirects === "true",
        limit: query.limit ?? DEFAULT_LIST_LIMIT,
      }),
    };
  });

  app.get("/api/subjects/:id", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { subject: await actions.getSubject(id) };
  });

  app.get("/api/subjects/:id/detail", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return actions.getSubjectDetail(id);
  });

  app.patch("/api/subjects/:id", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return actions.updateSubject(id, subjectPatchSchema.parse(request.body));
  });
}
