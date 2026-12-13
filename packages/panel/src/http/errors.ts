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

/** Never echoes values the caller sent: only the path and the rule that failed. */
function describeZod(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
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
