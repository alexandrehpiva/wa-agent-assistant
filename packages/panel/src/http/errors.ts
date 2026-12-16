import { PANEL_ERROR_STATUS } from "@wa-agent/contracts";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ActionError } from "../actions/index.js";
import type { ApiError, ApiErrorCode } from "../contracts/api.js";

export function sendError(
  reply: FastifyReply,
  code: ApiErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): FastifyReply {
  const body: ApiError = { error: { code, message, ...(details === undefined ? {} : { details }) } };
  return reply.status(PANEL_ERROR_STATUS[code]).send(body);
}

/** The message of an issue that would repeat a name the caller sent (zod lists the unknown keys by name). */
const UNKNOWN_FIELD_MESSAGE = "unknown field";

/** Never echoes what the caller sent, names included: only the path of our own fields and the rule that failed. */
function describeZod(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const message = issue.code === "unrecognized_keys" ? UNKNOWN_FIELD_MESSAGE : issue.message;
      return `${issue.path.join(".") || "input"}: ${message}`;
    })
    .join("; ");
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof ActionError) return sendError(reply, error.code, error.message, error.details);
    if (error instanceof ZodError) return sendError(reply, "invalid_input", describeZod(error));
    if (error.name === "NotFoundError") return sendError(reply, "not_found", "Not found");
    const status = (error as FastifyError).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return sendError(reply, "invalid_input", "The request could not be read");
    }
    request.log.error({ err: error }, "request failed");
    return sendError(reply, "internal", "Something went wrong");
  });
}
