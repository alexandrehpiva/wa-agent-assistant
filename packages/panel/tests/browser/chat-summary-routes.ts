/**
 * The panel's summary routes for the browser script, until the real ones are in the server. They are registered only
 * when the server does not have them (`hasRoute`), so once the real routes exist this file does nothing. Each route only
 * translates between the browser and the fake assistant's daemon protocol, over its socket: the summary the owner edits
 * or deletes is the one the fake keeps, and its journal carries the `summary.updated` event.
 */
import { request } from "node:http";
import { CHAT_ROUTES, CHAT_RPC, chatSummaryPutBodySchema } from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import type { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };

/** One control call to the fake daemon's socket, as the panel makes it (command-line actor). */
function callDaemon(socketPath: string, method: string, input: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ input });
    const outgoing = request(
      {
        socketPath,
        method: "POST",
        path: `/rpc/${method}`,
        headers: { "x-wa-actor": "cli", "content-type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok: boolean; data?: unknown };
          if (body.ok) resolve(body.data);
          else reject(new Error(`the assistant refused ${method}`));
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

export function registerChatSummaryRoutes(app: FastifyInstance, fake: FakeChatAssistant): void {
  const has = (method: "GET" | "PUT" | "DELETE") =>
    app.hasRoute({ method, url: CHAT_ROUTES.summaryGet.path });
  if (!has("GET")) {
    app.get(CHAT_ROUTES.summaryGet.path, OWNER_ONLY, () =>
      callDaemon(fake.socketPath, CHAT_RPC.summaryGet, {}),
    );
  }
  if (!has("PUT")) {
    app.put(CHAT_ROUTES.summaryPut.path, OWNER_ONLY, (request) =>
      callDaemon(fake.socketPath, CHAT_RPC.summarySet, chatSummaryPutBodySchema.parse(request.body)),
    );
  }
  if (!has("DELETE")) {
    app.delete(CHAT_ROUTES.summaryDelete.path, OWNER_ONLY, () =>
      callDaemon(fake.socketPath, CHAT_RPC.summaryClear, {}),
    );
  }
}
