import { CHAT_STREAM, chatStreamQuerySchema, STREAM_EVENT_NAMES } from "@wa-agent/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChangeBus } from "../../contracts/bus.js";
import type { ChatRelay, ChatRelayMessage, Timers } from "../../contracts/chat.js";
import { SseConnection } from "../sse-connection.js";

export const DEFAULT_HEARTBEAT_MS = CHAT_STREAM.sseHeartbeatMs;

export interface StreamDeps {
  bus: ChangeBus;
  relay: ChatRelay;
  timers: Timers;
  heartbeatMs: number;
  ceilingBytes: number;
}

const DIGITS = /^\d+$/;

/**
 * The id the browser resumes from: the `Last-Event-ID` header wins over `?lastEventId=`; garbage counts as none. A
 * header that is not a safe integer is garbage too (the query holds the same line), so a number no event can have never
 * reaches the relay.
 */
function resumePoint(request: FastifyRequest, fromQuery: number | undefined): number | null {
  const header = request.headers["last-event-id"];
  const value = Array.isArray(header) ? header[0] : header;
  if (value !== undefined && DIGITS.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return fromQuery ?? null;
}

function frameOf(message: ChatRelayMessage) {
  if (message.kind === "connection") return { event: STREAM_EVENT_NAMES.Chat, data: message.connection };
  return { event: STREAM_EVENT_NAMES.Chat, id: message.event.id, data: message.event };
}

/**
 * Server-sent events. Every change on the bus becomes a `change` event (no id). Every event of the assistant's chat
 * becomes a `chat` event with `id: <event id>`; the panel's own `chat.connection` event has no id. A comment line keeps
 * idle streams alive and `retry:` sets the reconnection pause.
 */
export function streamRoutes(app: FastifyInstance, deps: StreamDeps): void {
  const connections = new Set<SseConnection>();

  app.get("/api/stream", { config: { access: ["owner"] } }, async (request, reply) => {
    const query = chatStreamQuerySchema.parse(request.query);
    const resumeFrom = resumePoint(request, query.lastEventId);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });

    let unsubscribeChat: (() => void) | null = null;
    const connection: SseConnection = new SseConnection(raw, {
      timers: deps.timers,
      heartbeatMs: deps.heartbeatMs,
      ceilingBytes: deps.ceilingBytes,
      retryMs: CHAT_STREAM.sseRetryMs,
      onClose: () => {
        unsubscribeBus();
        unsubscribeChat?.();
        connections.delete(connection);
      },
    });
    connections.add(connection);
    const unsubscribeBus = deps.bus.subscribe((change) => {
      connection.send({ event: STREAM_EVENT_NAMES.Change, data: change });
    });
    request.raw.on("close", () => connection.close());

    try {
      const subscription = await deps.relay.subscribe(resumeFrom, (message) => {
        if (!connection.closed) connection.send(frameOf(message));
      });
      unsubscribeChat = () => subscription.unsubscribe();
      if (connection.closed) subscription.unsubscribe();
      else connection.settle();
    } catch (error) {
      // The subjects stream must not depend on the chat: it goes on without it.
      request.log.error({ err: error }, "chat relay subscription failed");
      connection.settle();
    }
  });

  app.addHook("onClose", async () => {
    for (const connection of [...connections]) connection.close();
  });
}
