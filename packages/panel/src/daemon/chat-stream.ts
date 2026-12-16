/**
 * `GET /stream/chat-events?after=<id>` over the daemon's unix socket: NDJSON, one event per line and a `ping` line every
 * 15 s. Lines are read as they arrive; a line that is not JSON or not a known event (a newer assistant may add types) is
 * skipped, never fatal. The stream ends when the assistant closes it, when nothing arrives for `idleMs` (the pings
 * would have), or when the caller closes it.
 */
import { request } from "node:http";
import { CHAT_STREAM, CHAT_STREAM_ROUTES, chatStreamLineSchema } from "@wa-agent/contracts";
import type { ChatStreamHandle, ChatStreamListener } from "../contracts/chat.js";
import { BAD_RESPONSE_CODE, DaemonRpcError, DaemonUnavailableError, UnavailableReason } from "./errors.js";
import { ACTOR, ACTOR_HEADER, envelopeSchema, unavailableFrom } from "./rpc-transport.js";

/** No line for this long, pings included, means the link is dead. Three pings. */
export const DEFAULT_STREAM_IDLE_MS = CHAT_STREAM.daemonPingMs * 3;
/** A single line larger than this is not an event: the stream is dropped instead of buffering without end. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const HTTP_OK = 200;

export interface ChatStreamOptions {
  socketPath: string;
  /** `after` of the journal replay, or `null` for everything it holds. */
  after: number | null;
  listener: ChatStreamListener;
  idleMs?: number;
}

/** What a refusal in the body of a non-200 answer means: the error envelope of the daemon, or an unreadable body. */
function refusalFrom(status: number, body: string): Error {
  try {
    const envelope = envelopeSchema.safeParse(JSON.parse(body));
    if (envelope.success && !envelope.data.ok) {
      const { code, message, details } = envelope.data.error;
      return new DaemonRpcError(code, message, details);
    }
  } catch {
    // Not JSON: reported below.
  }
  return new DaemonRpcError(BAD_RESPONSE_CODE, `the chat stream answered with status ${status}`);
}

export function openChatEventStream(options: ChatStreamOptions): ChatStreamHandle {
  const { socketPath, listener } = options;
  const query = options.after === null ? "" : `?after=${options.after}`;
  let finished = false;
  let timedOut = false;

  const finish = (error: Error | null): void => {
    if (finished) return;
    finished = true;
    listener.onEnd(error);
  };

  const req = request(
    {
      socketPath,
      path: `${CHAT_STREAM_ROUTES.events.path}${query}`,
      method: CHAT_STREAM_ROUTES.events.method,
      headers: { [ACTOR_HEADER]: ACTOR, accept: "application/x-ndjson" },
      timeout: options.idleMs ?? DEFAULT_STREAM_IDLE_MS,
    },
    (res) => {
      if (res.statusCode !== HTTP_OK) {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => finish(refusalFrom(res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"))));
        res.on("error", (error: NodeJS.ErrnoException) => finish(unavailableFrom(error, socketPath)));
        return;
      }
      listener.onOpen();
      res.setEncoding("utf8");
      let pending = "";
      res.on("data", (chunk: string) => {
        pending += chunk;
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (line !== "" && !finished) deliver(line);
          newline = pending.indexOf("\n");
        }
        if (Buffer.byteLength(pending) > MAX_LINE_BYTES) {
          req.destroy(new DaemonUnavailableError(UnavailableReason.Closed, "a stream line was too large"));
        }
      });
      res.on("end", () => finish(null));
      res.on("error", (error: NodeJS.ErrnoException) => finish(unavailableFrom(error, socketPath)));
      res.on("close", () => {
        if (res.complete) return;
        finish(
          new DaemonUnavailableError(
            timedOut ? UnavailableReason.Timeout : UnavailableReason.Closed,
            "the chat stream was cut",
          ),
        );
      });
    },
  );

  function deliver(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = chatStreamLineSchema.safeParse(value);
    if (parsed.success && parsed.data.type !== "ping") listener.onEvent(parsed.data);
  }

  req.on("timeout", () => {
    timedOut = true;
    req.destroy(
      new DaemonUnavailableError(UnavailableReason.Timeout, "nothing arrived on the chat stream in time"),
    );
  });
  req.on("error", (error: NodeJS.ErrnoException) => {
    finish(error instanceof DaemonUnavailableError ? error : unavailableFrom(error, socketPath));
  });
  req.end();

  return {
    close(): void {
      if (finished) return;
      finished = true;
      req.destroy();
    },
  };
}
