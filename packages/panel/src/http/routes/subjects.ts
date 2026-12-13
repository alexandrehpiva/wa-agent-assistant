import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { subjectPatchSchema } from "../../contracts/api.js";
import { SubjectState } from "../../contracts/domain.js";
import { limitQuery } from "../parse.js";

const listQuery = z.object({
  state: z.enum([SubjectState.Open, SubjectState.Closed]).optional(),
  limit: limitQuery(200),
});
const idParams = z.object({ id: z.string().min(1) });

export function subjectRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/subjects", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { state, limit } = listQuery.parse(request.query);
    return { subjects: await actions.listSubjects({ ...(state === undefined ? {} : { state }), limit }) };
  });

  app.get("/api/subjects/:id", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return { subject: await actions.getSubject(id) };
  });

  app.patch("/api/subjects/:id", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    const patch = subjectPatchSchema.parse(request.body);
    return {
      subject: await actions.updateSubject(id, {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.state === undefined ? {} : { state: patch.state }),
      }),
    };
  });
}
