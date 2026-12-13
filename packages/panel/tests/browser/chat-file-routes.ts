/**
 * The panel's file and pin routes for the browser script, until the real ones are in the server. They are registered
 * only when the server does not have them (`hasRoute`), so once the real routes exist this file does nothing. Each route
 * only translates between the browser and the fake assistant's daemon protocol, over its socket: the uploads, the
 * downloads, the list, the links and the pins all run through the fake's file store and journal.
 */
import { request } from "node:http";
import {
  CHAT_REASON_TO_ERROR,
  CHAT_ROUTES,
  type ChatReason,
  chatFilesQuerySchema,
} from "@wa-agent/contracts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { sendError } from "../../src/http/errors.js";
import type { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };
const BIG_BODY_BYTES = 40 * 1024 * 1024;

interface DaemonAnswer {
  status: number;
  type: string;
  range: string | null;
  bytes: Buffer;
}

/** One call to the fake daemon's socket, as the panel would make it (command-line actor). */
function callDaemon(
  socketPath: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  options: { body?: Buffer; type?: string; range?: string } = {},
): Promise<DaemonAnswer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        socketPath,
        method,
        path,
        headers: {
          "x-wa-actor": "cli",
          ...(options.type === undefined ? {} : { "content-type": options.type }),
          ...(options.range === undefined ? {} : { range: options.range }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 500,
            type: String(response.headers["content-type"] ?? "application/octet-stream"),
            range:
              typeof response.headers["content-range"] === "string"
                ? response.headers["content-range"]
                : null,
            bytes: Buffer.concat(chunks),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}

async function rpc(socketPath: string, name: string, input: unknown): Promise<DaemonAnswer> {
  return callDaemon(socketPath, "POST", `/rpc/${name}`, {
    body: Buffer.from(JSON.stringify({ input })),
    type: "application/json",
  });
}

/** The answer of the daemon as an object (`{ ok, data }` or `{ ok: false, error }`). */
function parsed(answer: DaemonAnswer): {
  ok: boolean;
  data?: unknown;
  error?: { details?: { reason?: string } };
} {
  return JSON.parse(answer.bytes.toString("utf8"));
}

/** A refusal of the daemon as the panel words it: its reason becomes the panel's error code. */
function refuse(reply: FastifyReply, answer: DaemonAnswer): FastifyReply {
  const reason = parsed(answer).error?.details?.reason as ChatReason | undefined;
  const mapped = reason === undefined ? undefined : CHAT_REASON_TO_ERROR[reason];
  return sendError(reply, mapped?.code ?? "internal", reason ?? "failed");
}

/** The first part of a multipart body that is the `file` field: its name, content type and bytes. */
function filePart(body: Buffer, contentType: string): { name: string; type: string; bytes: Buffer } | null {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const marker = boundary?.[1] ?? boundary?.[2];
  if (marker === undefined) return null;
  const delimiter = Buffer.from(`--${marker}`);
  let from = body.indexOf(delimiter);
  while (from >= 0) {
    const headEnd = body.indexOf("\r\n\r\n", from);
    const next = body.indexOf(delimiter, from + delimiter.length);
    if (headEnd < 0 || next < 0) return null;
    const head = body.subarray(from + delimiter.length, headEnd).toString("utf8");
    if (/name="file"/.test(head)) {
      const name = /filename="([^"]*)"/.exec(head)?.[1] ?? "arquivo";
      const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? "application/octet-stream";
      return { name, type, bytes: body.subarray(headEnd + 4, next - 2) };
    }
    from = next;
  }
  return null;
}

export function registerChatFileRoutes(app: FastifyInstance, chat: FakeChatAssistant): void {
  if (app.hasRoute({ method: "POST", url: CHAT_ROUTES.filesPost.path })) return;
  const socket = chat.socketPath;

  app.addContentTypeParser(
    "multipart/form-data",
    { parseAs: "buffer", bodyLimit: BIG_BODY_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.post(CHAT_ROUTES.filesPost.path, { ...OWNER_ONLY, bodyLimit: BIG_BODY_BYTES }, async (req, reply) => {
    const part = filePart(req.body as Buffer, String(req.headers["content-type"] ?? ""));
    if (part === null) return sendError(reply, "invalid_input", "no file");
    const answer = await callDaemon(
      socket,
      "PUT",
      `/stream/chat-files?name=${encodeURIComponent(part.name)}&conversation=web`,
      { body: part.bytes, type: part.type },
    );
    if (answer.status !== 200) return refuse(reply, answer);
    return { file: (parsed(answer).data as { file: unknown }).file };
  });

  app.get(CHAT_ROUTES.filesGet.path, OWNER_ONLY, async (req, reply) => {
    const answer = await rpc(socket, "chatFileList", chatFilesQuerySchema.parse(req.query));
    const body = parsed(answer);
    if (!body.ok) return refuse(reply, answer);
    return body.data;
  });

  app.get(CHAT_ROUTES.fileGet.path, OWNER_ONLY, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inline = (req.query as { inline?: string }).inline === "1";
    const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const answer = await callDaemon(socket, "GET", `/stream/chat-files/${encodeURIComponent(id)}`, {
      ...(range === undefined ? {} : { range }),
    });
    if (answer.status >= 400) return refuse(reply, answer);
    reply
      .code(answer.status)
      .header("content-type", answer.type)
      .header("x-content-type-options", "nosniff")
      .header("accept-ranges", "bytes")
      .header("content-disposition", inline ? "inline" : "attachment");
    if (answer.range !== null) reply.header("content-range", answer.range);
    return reply.send(answer.bytes);
  });

  for (const [route, name] of [
    [CHAT_ROUTES.pin, "chatPin"],
    [CHAT_ROUTES.unpin, "chatUnpin"],
  ] as const) {
    app.route({
      method: route.method,
      url: route.path,
      ...OWNER_ONLY,
      handler: async (req, reply) => {
        const answer = await rpc(socket, name, { messageId: (req.params as { id: string }).id });
        const body = parsed(answer);
        if (!body.ok) return refuse(reply, answer);
        return body.data;
      },
    });
  }
}
