/**
 * The two binary calls of the chat files over the daemon's unix socket: `PUT /stream/chat-files` (the body is the
 * file, streamed, nothing is kept here) and `GET /stream/chat-files/<id>` (the bytes come back as a stream). A refusal
 * of the assistant is its usual error envelope, read into `DaemonRpcError`.
 */
import { type IncomingHttpHeaders, request } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CHAT_STREAM_ROUTES,
  type ChatFilePutOutput,
  chatFilePutOutputSchema,
  WEB_CONVERSATION_ID,
} from "@wa-agent/contracts";
import type { ChatFileDownload, ChatFileDownloadRequest } from "../contracts/chat.js";
import { BAD_RESPONSE_CODE, DaemonRpcError, DaemonUnavailableError, UnavailableReason } from "./errors.js";
import { ACTOR, ACTOR_HEADER, envelopeSchema, unavailableFrom } from "./rpc-transport.js";
import { parseWire } from "./wire.js";

const HTTP_RANGE_NOT_SATISFIABLE = 416;
/** How long a socket error during an upload waits for an answer that may already be on its way. */
const LATE_ANSWER_GRACE_MS = 100;
const HTTP_ERROR_FLOOR = 400;
/** The headers of a download the panel passes on to the browser (nothing else of the daemon's answer). */
const PASSED_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "x-content-type-options",
  "content-security-policy",
  "cache-control",
] as const;

export interface ChatFilesTransport {
  socketPath: string;
  /** Inactivity deadline of the socket, in ms. */
  timeoutMs: number;
}

function refusalOf(text: string, what: string): DaemonRpcError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new DaemonRpcError(BAD_RESPONSE_CODE, `${what} answered with something that is not JSON`);
  }
  const envelope = envelopeSchema.safeParse(parsed);
  if (!envelope.success || envelope.data.ok) {
    return new DaemonRpcError(BAD_RESPONSE_CODE, `${what} answered with an unknown envelope`);
  }
  const { code, message, details } = envelope.data.error;
  return new DaemonRpcError(code, message, details);
}

/**
 * Streams `body` to the assistant as the file `name` and returns the reference it answers with. `recorded` marks audio
 * the chat's own recorder captured from the microphone (the assistant checks the bytes are audio).
 */
export function putChatFile(
  transport: ChatFilesTransport,
  name: string,
  body: AsyncIterable<Uint8Array>,
  recorded = false,
): Promise<ChatFilePutOutput> {
  const query = new URLSearchParams({
    name,
    conversation: WEB_CONVERSATION_ID,
    ...(recorded ? { recorded: "1" } : {}),
  });
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = request(
      {
        socketPath: transport.socketPath,
        path: `${CHAT_STREAM_ROUTES.filePut.path}?${query.toString()}`,
        method: "PUT",
        headers: { "content-type": "application/octet-stream", [ACTOR_HEADER]: ACTOR },
        timeout: transport.timeoutMs,
      },
      (res) => {
        // The assistant may answer before the body is over (a file too large): that answer is the result.
        answered = true;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text) as unknown;
            const envelope = envelopeSchema.safeParse(parsed);
            if (envelope.success && envelope.data.ok) {
              resolve(parseWire(chatFilePutOutputSchema, envelope.data.data, "chat file upload"));
              return;
            }
          } catch {
            // Falls through to the refusal reader, which words the problem.
          }
          reject(refusalOf(text, "the file upload"));
        });
        res.on("error", (error: NodeJS.ErrnoException) =>
          reject(unavailableFrom(error, transport.socketPath)),
        );
      },
    );
    req.on("timeout", () =>
      req.destroy(
        new DaemonUnavailableError(UnavailableReason.Timeout, `no answer within ${transport.timeoutMs} ms`),
      ),
    );
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (answered) return;
      const failure =
        error instanceof DaemonUnavailableError ? error : unavailableFrom(error, transport.socketPath);
      // A refusal that came before the end of the body can reach the socket just after a write failed: it gets a moment.
      setTimeout(() => {
        if (!answered) reject(failure);
      }, LATE_ANSWER_GRACE_MS);
    });
    pipeline(Readable.from(body), req).catch((error: unknown) => {
      // A source that failed (a damaged upload) is the cause; a socket cut after the answer is not an error.
      if (answered) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      // A write that failed because the assistant closed the socket may have an answer on its way (a refusal before the
      // end of the body): it gets a moment. Any other failure, such as a damaged upload, is the cause.
      const code = (failure as NodeJS.ErrnoException).code;
      if (code !== "EPIPE" && code !== "ECONNRESET" && code !== "ERR_STREAM_PREMATURE_CLOSE") {
        reject(failure);
        return;
      }
      setTimeout(() => {
        if (!answered) reject(unavailableFrom(failure as NodeJS.ErrnoException, transport.socketPath));
      }, LATE_ANSWER_GRACE_MS);
    });
  });
}

function passedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PASSED_HEADERS) {
    const value = headers[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

/** Opens the bytes of a file (all of it or a range). The answer starts as soon as the assistant's headers arrive. */
export function getChatFile(
  transport: ChatFilesTransport,
  input: ChatFileDownloadRequest,
): Promise<ChatFileDownload> {
  const query = new URLSearchParams();
  if (input.token !== undefined) query.set("token", input.token);
  if (input.inline === true) query.set("inline", "1");
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: transport.socketPath,
        path: `${CHAT_STREAM_ROUTES.fileGet.path}/${encodeURIComponent(input.id)}${suffix}`,
        method: "GET",
        headers: {
          [ACTOR_HEADER]: ACTOR,
          ...(input.range === undefined ? {} : { range: input.range }),
        },
        timeout: transport.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= HTTP_ERROR_FLOOR && status !== HTTP_RANGE_NOT_SATISFIABLE) {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => reject(refusalOf(Buffer.concat(chunks).toString("utf8"), "the file download")));
          return;
        }
        resolve({ status, headers: passedHeaders(res.headers), body: res });
      },
    );
    req.on("timeout", () =>
      req.destroy(
        new DaemonUnavailableError(UnavailableReason.Timeout, `no answer within ${transport.timeoutMs} ms`),
      ),
    );
    req.on("error", (error: NodeJS.ErrnoException) =>
      reject(error instanceof DaemonUnavailableError ? error : unavailableFrom(error, transport.socketPath)),
    );
    req.end();
  });
}
