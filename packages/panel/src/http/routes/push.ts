/** Web Push routes. Owner only: the guard refuses the assistant's token, and a write also needs the Origin. */
import {
  PUSH_ROUTES,
  pushKeyResponseSchema,
  pushPresenceBodySchema,
  pushSubscribeResponseSchema,
  pushSubscriptionBodySchema,
  pushUnsubscribeBodySchema,
} from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import type { PushPort } from "../../contracts/push.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };

export function pushRoutes(app: FastifyInstance, push: PushPort): void {
  app.get(PUSH_ROUTES.key.path, OWNER_ONLY, async () =>
    pushKeyResponseSchema.parse({ publicKey: await push.publicKey() }),
  );

  app.post(PUSH_ROUTES.subscribe.path, OWNER_ONLY, async (request) => {
    const devices = await push.subscribe(pushSubscriptionBodySchema.parse(request.body));
    return pushSubscribeResponseSchema.parse({ ok: true, devices });
  });

  app.post(PUSH_ROUTES.unsubscribe.path, OWNER_ONLY, async (request) => {
    const { endpoint } = pushUnsubscribeBodySchema.parse(request.body);
    return { ok: true, removed: await push.unsubscribe(endpoint) };
  });

  app.post(PUSH_ROUTES.presence.path, OWNER_ONLY, async (request) => {
    const { clientId, visible } = pushPresenceBodySchema.parse(request.body);
    push.reportPresence(clientId, visible);
    return { ok: true };
  });
}
