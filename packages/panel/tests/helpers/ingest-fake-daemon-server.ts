/** A fake daemon: an HTTP server on a temporary unix socket that answers `POST /rpc/<method>` from a table. */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

/** Return `{ ok: true, data }`, `{ ok: false, error }` or a raw string (sent as is) per method. */
export type RouteHandler = (input: unknown) => unknown | Promise<unknown>;

export interface FakeDaemonServer {
  socketPath: string;
  requests: RecordedRequest[];
  routes: Record<string, RouteHandler>;
  close(): Promise<void>;
}

export async function startFakeDaemonServer(
  routes: Record<string, RouteHandler> = {},
): Promise<FakeDaemonServer> {
  const dir = await mkdtemp(join(tmpdir(), "wd-"));
  const socketPath = join(dir, "d.sock");
  const requests: RecordedRequest[] = [];
  const table = routes;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body: unknown = raw === "" ? null : JSON.parse(raw);
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const name = (req.url ?? "").replace("/rpc/", "");
      const handler = table[name];
      const input = (body as { input?: unknown } | null)?.input;
      const answer =
        handler === undefined
          ? { ok: false, error: { code: "NOT_FOUND", message: `no route ${name}` } }
          : await handler(input);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(typeof answer === "string" ? answer : JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    requests,
    routes: table,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const ok = (data: unknown) => ({ ok: true, data });
export const fail = (code: string, message: string) => ({ ok: false, error: { code, message } });

/** A wire-format message as the daemon returns it (extra fields included, to prove they are ignored). */
export function wireMessage(seq: number, text: string | null, overrides: Record<string, unknown> = {}) {
  return {
    id: `wire-${seq}`,
    chatJid: "5511900000000@s.whatsapp.net",
    senderJid: null,
    senderName: null,
    fromMe: true,
    timestamp: 1_700_000_000_000 + seq,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq,
    ...overrides,
  };
}
