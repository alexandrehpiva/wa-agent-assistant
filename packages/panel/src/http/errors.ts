import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ActionError } from "../actions/index.js";
import type { ApiError, ApiErrorCode } from "../contracts/api.js";

const STATUS: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_input: 400,
  daemon_unavailable: 503,
  internal: 500,
};

export function sendError(reply: FastifyReply, code: ApiErrorCode, message: string): FastifyReply {
  const body: ApiError = { error: { code, message } };
  return reply.status(STATUS[code]).send(body);
}

/** Never echoes values the caller sent: only the path and the rule that failed. */
function describeZod(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof ActionError) return sendError(reply, error.code, error.message);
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
