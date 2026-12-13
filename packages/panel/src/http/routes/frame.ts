import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Actions } from "../../actions/index.js";
import { ViewFormat } from "../../contracts/domain.js";
import { sendError } from "../errors.js";

const idParams = z.object({ id: z.string().min(1) });

/**
 * The view runs in an opaque origin (the UI frames it with `sandbox="allow-scripts"` and no
 * `allow-same-origin`); the policy also keeps it from reaching the network.
 */
export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: https:",
  "font-src data: https:",
  "media-src data: https:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

export function frameRoutes(app: FastifyInstance, actions: Actions): void {
  app.get("/views/:id/frame", { config: { access: ["owner"] } }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const view = await actions.getView(id);
    // Markdown is rendered by the UI, never served as a document.
    if (view.format !== ViewFormat.Html) return sendError(reply, "not_found", "No frame for this view");
    return reply
      .header("Content-Security-Policy", FRAME_CSP)
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Frame-Options", "SAMEORIGIN")
      .header("Cache-Control", "no-store")
      .type("text/html; charset=utf-8")
      .send(view.body);
  });
}
