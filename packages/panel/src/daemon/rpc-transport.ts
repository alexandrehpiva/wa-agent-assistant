/**
 * One HTTP call over the daemon's unix socket: `POST /rpc/<method>` with `{ "input": ... }`, answered with
 * `{ ok: true, data }` or `{ ok: false, error: { code, message } }`. `node:http` only.
 */
import { request } from "node:http";
import { z } from "zod";
import { BAD_RESPONSE_CODE, DaemonRpcError, DaemonUnavailableError, UnavailableReason } from "./errors.js";

/** The panel acts as the command-line actor on every route of the daemon. */
export const ACTOR_HEADER = "x-wa-actor";
export const ACTOR = "cli";

export const envelopeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
]);

export interface RpcCall {
  socketPath: string;
  method: string;
  input: unknown;
  /** Socket inactivity deadline, in ms. */
  timeoutMs: number;
}

export function unavailableFrom(error: NodeJS.ErrnoException, socketPath: string): DaemonUnavailableError {
  if (error.code === "ENOENT") {
    return new DaemonUnavailableError(UnavailableReason.SocketMissing, `no socket at ${socketPath}`);
  }
  if (error.code === "ECONNREFUSED") {
    return new DaemonUnavailableError(UnavailableReason.Refused, "connection refused");
  }
  return new DaemonUnavailableError(UnavailableReason.Closed, error.code ?? error.message);
}

function readBody(call: RpcCall): Promise<string> {
  const body = JSON.stringify({ input: call.input });
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const req = request(
      {
        socketPath: call.socketPath,
        path: `/rpc/${call.method}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          [ACTOR_HEADER]: ACTOR,
        },
        timeout: call.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", (error: NodeJS.ErrnoException) => reject(unavailableFrom(error, call.socketPath)));
        res.on("close", () => {
          if (!res.complete) {
            reject(
              new DaemonUnavailableError(
                timedOut ? UnavailableReason.Timeout : UnavailableReason.Closed,
                "connection cut before the answer finished",
              ),
            );
          }
        });
      },
    );
    req.on("timeout", () => {
      timedOut = true;
      req.destroy(
        new DaemonUnavailableError(UnavailableReason.Timeout, `no answer within ${call.timeoutMs} ms`),
      );
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      reject(error instanceof DaemonUnavailableError ? error : unavailableFrom(error, call.socketPath));
    });
    req.end(body);
  });
}

/** Performs the call and returns the `data` of the envelope; an error envelope becomes `DaemonRpcError`. */
export async function callRpc(call: RpcCall): Promise<unknown> {
  const text = await readBody(call);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DaemonRpcError(BAD_RESPONSE_CODE, `${call.method} answered with something that is not JSON`);
  }
  const envelope = envelopeSchema.safeParse(parsed);
  if (!envelope.success) {
    throw new DaemonRpcError(BAD_RESPONSE_CODE, `${call.method} answered with an unknown envelope`);
  }
  if (!envelope.data.ok) {
    throw new DaemonRpcError(
      envelope.data.error.code,
      envelope.data.error.message,
      envelope.data.error.details,
    );
  }
  return envelope.data.data;
}
