import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { groupCreateBodySchema, groupPatchBodySchema, groupsQuerySchema } from "../../contracts/api.js";
import { PanelGroupState } from "../../contracts/domain.js";

const idParams = z.object({ id: z.string().min(1) });

export function groupRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/api/groups", { config: { access: ["owner", "agent"] } }, async (request) => {
    const { state } = groupsQuerySchema.parse(request.query);
    return { groups: await actions.listGroups(state ?? PanelGroupState.Active) };
  });

  app.post("/api/groups", { config: { access: ["owner"] } }, async (request) =>
    actions.createGroup(groupCreateBodySchema.parse(request.body)),
  );

  app.patch("/api/groups/:id", { config: { access: ["owner"] } }, async (request) => {
    const { id } = idParams.parse(request.params);
    return actions.patchGroup(id, groupPatchBodySchema.parse(request.body));
  });
}
