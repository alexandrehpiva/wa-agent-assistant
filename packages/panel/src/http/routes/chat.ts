/** Chat routes (spec 2.1). Owner cookie only: the guard refuses the agent token, and a write also needs the Origin. */

import {
  CHAT_FILE_HARD_MAX_BYTES,
  CHAT_ROUTES,
  chatApprovalDecisionBodySchema,
  chatFileDownloadQuerySchema,
  chatFilesCleanupBodySchema,
  chatFilesPostQuerySchema,
  chatFilesQuerySchema,
  chatFlaggedQuerySchema,
  chatFlagParamsSchema,
  chatGateCodeBodySchema,
  chatIdSchema,
  chatMessagesPostBodySchema,
  chatMessagesQuerySchema,
  chatSearchQuerySchema,
  chatSummaryPutBodySchema,
  NOTIFICATION_ROUTES,
  notificationsQuerySchema,
  notifyInputSchema,
  ownerRequestDecideInputSchema,
  ownerRequestKeySchema,
  ownerRequestOpenSchema,
  ownerRequestSettleSchema,
} from "@wa-agent/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ActionError, type ChatActions } from "../../actions/index.js";
import { withSafeDisposition } from "../file-disposition.js";
import { boundaryOf, fileNameOf, MultipartError, MultipartReader, streamedBody } from "../multipart.js";

const OWNER_ONLY = { config: { access: ["owner"] as const } };
const idParams = z.object({ id: chatIdSchema });
const keyParams = z.object({ key: ownerRequestKeySchema });
/** The decision of the owner on a request the daemon holds; the key is the one of the address. */
const decideBodySchema = ownerRequestDecideInputSchema.omit({ key: true });
const HTTP_ACCEPTED = 202;
const HTTP_CREATED = 201;
/** The owner cookie, or a link token the assistant checks (a download opened by a link has no cookie). */
const OWNER_OR_LINK = { config: { access: ["owner", "link"] as const } };

const MULTIPART_FRAMING_ALLOWANCE_BYTES = 16 * 1024 * 1024;
/**
 * The most of an upload the panel reads after it already refused it; a body that goes on past it is cut. It is the
 * largest file the assistant accepts (`CHAT_FILE_HARD_MAX_BYTES`) plus room for the multipart framing around it.
 */
const MAX_DISCARD_BYTES = CHAT_FILE_HARD_MAX_BYTES + MULTIPART_FRAMING_ALLOWANCE_BYTES;

export function chatRoutes(app: FastifyInstance, actions: ChatActions): void {
  app.post(CHAT_ROUTES.messagesPost.path, OWNER_ONLY, async (request, reply) => {
    const result = await actions.send(chatMessagesPostBodySchema.parse(request.body));
    // A resend of a message the assistant already has is a 200 with the same message, not a new acceptance.
    reply.code(result.duplicate ? 200 : HTTP_ACCEPTED);
    return { message: result.message };
  });

  app.get(CHAT_ROUTES.messagesGet.path, OWNER_ONLY, async (request) =>
    actions.history(chatMessagesQuerySchema.parse(request.query)),
  );

  app.get(CHAT_ROUTES.search.path, OWNER_ONLY, async (request) =>
    actions.search(chatSearchQuerySchema.parse(request.query)),
  );

  app.get(CHAT_ROUTES.state.path, OWNER_ONLY, async () => actions.state());

  app.get(CHAT_ROUTES.commands.path, OWNER_ONLY, async () => actions.commands());

  app.post(CHAT_ROUTES.cancel.path, OWNER_ONLY, async () => actions.cancel());

  app.post(CHAT_ROUTES.approvalDecision.path, OWNER_ONLY, async (request) => {
    const { id } = idParams.parse(request.params);
    const { decision } = chatApprovalDecisionBodySchema.parse(request.body);
    return actions.decideApproval(id, decision);
  });

  app.post(CHAT_ROUTES.gateCode.path, OWNER_ONLY, async (request) => {
    const { id } = idParams.parse(request.params);
    const { code } = chatGateCodeBodySchema.parse(request.body);
    return actions.submitGateCode(id, code);
  });

  app.post(CHAT_ROUTES.newConversation.path, OWNER_ONLY, async () => actions.newConversation());

  app.post(CHAT_ROUTES.pin.path, OWNER_ONLY, async (request) =>
    actions.pin(idParams.parse(request.params).id),
  );
  app.delete(CHAT_ROUTES.unpin.path, OWNER_ONLY, async (request) =>
    actions.unpin(idParams.parse(request.params).id),
  );

  app.put(CHAT_ROUTES.flag.path, OWNER_ONLY, async (request) => {
    const { id, flag } = chatFlagParamsSchema.parse(request.params);
    return actions.flag(id, flag);
  });
  app.delete(CHAT_ROUTES.unflag.path, OWNER_ONLY, async (request) => {
    const { id, flag } = chatFlagParamsSchema.parse(request.params);
    return actions.unflag(id, flag);
  });
  app.get(CHAT_ROUTES.flagged.path, OWNER_ONLY, async (request) =>
    actions.flagged(chatFlaggedQuerySchema.parse(request.query)),
  );

  // The assistant's own call (its token): a bell entry and a push for the owner, who reads the list.
  app.post(NOTIFICATION_ROUTES.create.path, { config: { access: ["agent"] as const } }, async (request) =>
    actions.notify(notifyInputSchema.parse(request.body)),
  );
  // The daemon's own call: something it asked the owner on WhatsApp that expires, and the end of it.
  app.post(
    NOTIFICATION_ROUTES.requestOpen.path,
    { config: { access: ["agent"] as const } },
    async (request) => actions.openOwnerRequest(ownerRequestOpenSchema.parse(request.body)),
  );
  app.post(
    NOTIFICATION_ROUTES.requestSettle.path,
    { config: { access: ["agent"] as const } },
    async (request) => actions.settleOwnerRequest(ownerRequestSettleSchema.parse(request.body)),
  );
  app.get(NOTIFICATION_ROUTES.list.path, OWNER_ONLY, async (request) =>
    actions.notifications(notificationsQuerySchema.parse(request.query)),
  );

  // What the owner reads and decides on the detail page of a request: the daemon's own record, fetched on demand.
  app.get("/api/owner-requests/:key", OWNER_ONLY, async (request) =>
    actions.ownerRequestDetail(keyParams.parse(request.params).key),
  );
  app.post("/api/owner-requests/:key/decide", OWNER_ONLY, async (request) => {
    const { key } = keyParams.parse(request.params);
    const { decision, code } = decideBodySchema.parse(request.body);
    return actions.decideOwnerRequest(key, decision, code);
  });

  app.get(CHAT_ROUTES.summaryGet.path, OWNER_ONLY, async () => actions.summary());
  app.put(CHAT_ROUTES.summaryPut.path, OWNER_ONLY, async (request) =>
    actions.setSummary(chatSummaryPutBodySchema.parse(request.body).text),
  );
  app.delete(CHAT_ROUTES.summaryDelete.path, OWNER_ONLY, async () => actions.clearSummary());

  // The upload is read from the raw request and handed on as it arrives: no byte of the file is kept here.
  app.post(CHAT_ROUTES.filesPost.path, OWNER_ONLY, async (request, reply) => {
    // `recorded=1` comes only from the recorder of the chat; the assistant checks the bytes are audio.
    const { recorded } = chatFilesPostQuerySchema.parse(request.query);
    const boundary = boundaryOf(request.headers["content-type"]);
    if (boundary === null) throw new ActionError("invalid_input", "The upload must be multipart/form-data");
    const body = streamedBody(request.raw, MAX_DISCARD_BYTES);
    const reader = new MultipartReader(body.iterable, boundary);
    try {
      let stored: Awaited<ReturnType<ChatActions["uploadFile"]>> | null = null;
      for (let headers = await reader.nextPart(); headers !== null; headers = await reader.nextPart()) {
        const name = fileNameOf(headers);
        if (name === null) {
          // A field that is not a file is read and dropped.
          for await (const _chunk of reader.body()) void _chunk;
          continue;
        }
        if (stored !== null) throw new ActionError("invalid_input", "One file per request");
        stored = await actions.uploadFile(name, reader.body(), { recorded: recorded === "1" });
      }
      if (stored === null) throw new ActionError("invalid_input", "The request has no file");
      reply.code(HTTP_CREATED);
      return { file: stored };
    } catch (error) {
      // The browser may still be sending: the rest is read and dropped so it can finish and read the answer.
      body.discard();
      if (error instanceof MultipartError) throw new ActionError("invalid_input", "The upload is damaged");
      throw error;
    }
  });

  app.get(CHAT_ROUTES.filesGet.path, OWNER_ONLY, async (request) =>
    actions.listFiles(chatFilesQuerySchema.parse(request.query)),
  );

  app.get(CHAT_ROUTES.fileLink.path, OWNER_ONLY, async (request) =>
    actions.fileLink(idParams.parse(request.params).id),
  );

  app.post(CHAT_ROUTES.filesCleanup.path, OWNER_ONLY, async (request) =>
    actions.cleanupFiles(chatFilesCleanupBodySchema.parse(request.body)),
  );

  app.get(CHAT_ROUTES.fileGet.path, OWNER_OR_LINK, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const query = chatFileDownloadQuerySchema.parse(request.query);
    const range = request.headers.range;
    const download = await actions.downloadFile({
      id,
      ...(range === undefined ? {} : { range }),
      // The owner is known by the cookie; the token is for the browser that has none.
      ...(request.role === "link" && query.token !== undefined ? { token: query.token } : {}),
      ...(query.inline === "1" ? { inline: true } : {}),
    });
    reply.code(download.status);
    for (const [name, value] of Object.entries(withSafeDisposition(download.headers, query.inline === "1"))) {
      reply.header(name, value);
    }
    // Whatever the assistant said, only audio the player asked for inline is rendered; the rest is an attachment (see
    // `withSafeDisposition`), and nothing is ever sniffed.
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    request.raw.once("close", () => download.body.destroy());
    return reply.send(download.body);
  });
}
