import { STEP_NAMES, STEP_TOOLS } from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";
import { batchBodySchema, organizeStepBodySchemas, undoBodySchema } from "../../contracts/api.js";
import { organizeActorOf } from "../parse.js";

/**
 * `POST /api/organize/<step>` for the 13 atomic writes, `POST /api/organize/batch` and `POST /api/organize/undo`
 * (owner and agent). The author comes from the credential.
 */
export function organizeRoutes(app: FastifyInstance, actions: Actions): void {
  for (const step of STEP_NAMES) {
    app.post(STEP_TOOLS[step].route, { config: { access: ["owner", "agent"] } }, async (request) => {
      const body = organizeStepBodySchemas[step].parse(request.body);
      return actions.organizeStep(step, body, organizeActorOf(request));
    });
  }

  app.post("/api/organize/batch", { config: { access: ["owner", "agent"] } }, async (request) =>
    actions.organizeBatch(batchBodySchema.parse(request.body), organizeActorOf(request)),
  );

  app.post("/api/organize/undo", { config: { access: ["owner", "agent"] } }, async (request) =>
    actions.organizeUndo(undoBodySchema.parse(request.body), organizeActorOf(request)),
  );
}
