import { DEFAULT_UNDO_TOAST_SECONDS } from "../data/organize-settings.js";
import { contract, healthyHealth, json, kitchen, type RouteHandler, trip } from "./fakes.js";

export type { RouteHandler };

/** A healthy panel with three open subjects and nothing else. Tests override the routes they care about. */
export function baseRoutes(): Record<string, RouteHandler> {
  return {
    "GET /api/health": () => json(healthyHealth),
    "GET /api/settings/panel": () => json({ undoToastSeconds: DEFAULT_UNDO_TOAST_SECONDS }),
    "GET /api/subjects": ({ url }) =>
      json({ subjects: url.searchParams.get("state") === "closed" ? [] : [contract, kitchen, trip] }),
    "GET /api/subjects/s-kitchen": () => json({ subject: kitchen }),
    "GET /api/groups": () => json({ groups: [] }),
    "GET /api/events": () => json({ events: [] }),
    "GET /api/views": () => json({ views: [] }),
  };
}
