/** Settings routes (spec 10.2). Owner only: the guard refuses the assistant's token, and a write also needs the Origin. */
import {
  SETTINGS_ROUTES,
  settingsAssistantPatchBodySchema,
  settingsCancelBodySchema,
  settingsConfirmBodySchema,
  settingsHistoryQuerySchema,
  settingsPanelPatchBodySchema,
} from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import type { Actions } from "../../actions/index.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };

export function settingsRoutes(app: FastifyInstance, actions: Actions): void {
  app.get(SETTINGS_ROUTES.get.path, OWNER_ONLY, async () => actions.getSettings());

  app.patch(SETTINGS_ROUTES.assistantPatch.path, OWNER_ONLY, async (request) =>
    actions.patchAssistantSettings(settingsAssistantPatchBodySchema.parse(request.body)),
  );

  app.post(SETTINGS_ROUTES.assistantConfirm.path, OWNER_ONLY, async (request) =>
    actions.confirmAssistantSettings(settingsConfirmBodySchema.parse(request.body)),
  );

  app.post(SETTINGS_ROUTES.assistantCancel.path, OWNER_ONLY, async (request) =>
    actions.cancelAssistantSettings(settingsCancelBodySchema.parse(request.body)),
  );

  // Same path as the panel patch, read side: no call to the assistant, so it answers while the assistant is down.
  app.get(SETTINGS_ROUTES.panelPatch.path, OWNER_ONLY, async () => actions.getPanelSettings());

  app.patch(SETTINGS_ROUTES.panelPatch.path, OWNER_ONLY, async (request) =>
    actions.patchPanelSettings(settingsPanelPatchBodySchema.parse(request.body)),
  );

  app.get(SETTINGS_ROUTES.history.path, OWNER_ONLY, async (request) =>
    actions.settingsHistory(settingsHistoryQuerySchema.parse(request.query)),
  );
}
