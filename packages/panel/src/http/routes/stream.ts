import type { FastifyInstance } from "fastify";
import { STREAM_EVENT } from "../../contracts/api.js";
import type { ChangeBus } from "../../contracts/bus.js";

export const DEFAULT_HEARTBEAT_MS = 25_000;

/** Server-sent events: every change on the bus becomes a `change` event; a comment line keeps idle streams alive. */
export function streamRoutes(app: FastifyInstance, bus: ChangeBus, heartbeatMs: number): void {
  const closers = new Set<() => void>();

  app.get("/api/stream", { config: { access: ["owner"] } }, (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    raw.write(": connected\n\n");

    const unsubscribe = bus.subscribe((change) => {
      raw.write(`event: ${STREAM_EVENT}\ndata: ${JSON.stringify(change)}\n\n`);
    });
    const heartbeat = setInterval(() => raw.write(": ping\n\n"), heartbeatMs);
    heartbeat.unref();

    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      closers.delete(close);
      raw.end();
    };
    closers.add(close);
    request.raw.on("close", close);
    raw.on("error", close);
  });

  app.addHook("onClose", async () => {
    for (const close of [...closers]) close();
  });
}
