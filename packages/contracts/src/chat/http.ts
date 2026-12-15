/**
 * The chat routes of the panel (`/api/chat/*`, and the stream `/api/stream` that carries the `chat` events). Owner
 * cookie only: the agent token is refused with `forbidden`; a write needs an accepted `Origin`. The bodies and answers
 * are the ones of the assistant's routes (`rpc.ts`), with the differences noted below. Errors use the common envelope
 * (`errors.ts`).
 */
import { z } from "zod";
import { CHAT_LIMITS, chatFlagSchema, chatIdSchema, epochMsSchema } from "./constants.js";
import { chatEventSchema } from "./events.js";
import { chatMessageSchema, chatPendingRefsSchema, fileRefSchema } from "./messages.js";
import {
  CHAT_APPROVAL_DECISIONS,
  CHAT_FILE_DIRECTIONS,
  chatApprovalDecideOutputSchema,
  chatCancelOutputSchema,
  chatCommandsOutputSchema,
  chatFileCleanupInputSchema,
  chatFileCleanupOutputSchema,
  chatFileListOutputSchema,
  chatFlaggedOutputSchema,
  chatFlagOutputSchema,
  chatGateSubmitOutputSchema,
  chatHistoryOutputSchema,
  chatNewConversationOutputSchema,
  chatPinOutputSchema,
  chatSearchOutputSchema,
  chatSendInputSchema,
  chatStateOutputSchema,
  chatSummaryOutputSchema,
  chatSummarySetInputSchema,
  gateCodeSchema,
} from "./rpc.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** The panel routes of the chat: method and path (`:id` is a path parameter). */
export const CHAT_ROUTES = {
  messagesPost: { method: "POST", path: "/api/chat/messages" },
  messagesGet: { method: "GET", path: "/api/chat/messages" },
  search: { method: "GET", path: "/api/chat/search" },
  state: { method: "GET", path: "/api/chat/state" },
  commands: { method: "GET", path: "/api/chat/commands" },
  cancel: { method: "POST", path: "/api/chat/cancel" },
  approvalDecision: { method: "POST", path: "/api/chat/approvals/:id/decision" },
  gateCode: { method: "POST", path: "/api/chat/gates/:id/code" },
  newConversation: { method: "POST", path: "/api/chat/new" },
  summaryGet: { method: "GET", path: "/api/chat/summary" },
  summaryPut: { method: "PUT", path: "/api/chat/summary" },
  summaryDelete: { method: "DELETE", path: "/api/chat/summary" },
  pin: { method: "POST", path: "/api/chat/messages/:id/pin" },
  unpin: { method: "DELETE", path: "/api/chat/messages/:id/pin" },
  flag: { method: "PUT", path: "/api/chat/messages/:id/flags/:flag" },
  unflag: { method: "DELETE", path: "/api/chat/messages/:id/flags/:flag" },
  flagged: { method: "GET", path: "/api/chat/flagged" },
  filesPost: { method: "POST", path: "/api/chat/files" },
  filesGet: { method: "GET", path: "/api/chat/files" },
  fileGet: { method: "GET", path: "/api/chat/files/:id" },
  fileLink: { method: "GET", path: "/api/chat/files/:id/link" },
  filesCleanup: { method: "POST", path: "/api/chat/files/cleanup" },
  stream: { method: "GET", path: "/api/stream" },
} as const satisfies Record<string, { method: Method; path: string }>;

/** Names of the two kinds of event on `/api/stream`. `change` is the one of the subjects panel and has no id. */
export const STREAM_EVENT_NAMES = { Change: "change", Chat: "chat" } as const;

/**
 * Why the panel has no live link to the assistant's chat: the assistant did not answer, or its web channel is off
 * (`assistant.webChannel.enabled`).
 */
export const ChatConnectionReason = {
  Unavailable: "unavailable",
  ChannelDisabled: "channel_disabled",
} as const;
export type ChatConnectionReason = (typeof ChatConnectionReason)[keyof typeof ChatConnectionReason];
export const CHAT_CONNECTION_REASONS = Object.values(ChatConnectionReason) as [
  ChatConnectionReason,
  ...ChatConnectionReason[],
];

/**
 * The only `chat` event that does not come from the assistant: the panel says whether it has the live link to the
 * assistant's chat stream. It carries no `id` (the SSE frame has no `id:` line), so it never moves the resume point.
 * `reason` is `null` while connected.
 */
export const CHAT_CONNECTION_EVENT_TYPE = "chat.connection";
export const chatConnectionEventSchema = z.object({
  type: z.literal(CHAT_CONNECTION_EVENT_TYPE),
  at: epochMsSchema,
  connected: z.boolean(),
  reason: z.enum(CHAT_CONNECTION_REASONS).nullable(),
});
export type ChatConnectionEvent = z.infer<typeof chatConnectionEventSchema>;

/** The `data` of an SSE `chat` event as the browser reads it: an assistant event or the panel's connection event. */
export const chatSseDataSchema = z.union([chatEventSchema, chatConnectionEventSchema]);
export type ChatSseData = z.infer<typeof chatSseDataSchema>;

/* ---------- bodies, queries and answers ---------- */

/**
 * `POST /api/chat/messages`: the body of `chatSend` as the browser sends it. The dossier of a pending item is read by
 * the panel, never accepted from the browser, so the references here are the plain ones.
 */
export const chatMessagesPostBodySchema = chatSendInputSchema.extend({
  pendingRefs: chatPendingRefsSchema.optional(),
});
/** 202 `{ message }`; the same `clientId` again answers 200 with the same message and starts no new turn. */
export const chatMessagesPostResponseSchema = z.object({ message: chatMessageSchema });
export type ChatMessagesPostResponse = z.infer<typeof chatMessagesPostResponseSchema>;

const queryInt = (min: number, max?: number) => {
  const base = z.coerce.number().int().min(min);
  return max === undefined ? base : base.max(max);
};

/** `GET /api/chat/messages?before=<seq>&around=<messageId>&limit=`; the answer is the one of `chatHistory`. */
export const chatMessagesQuerySchema = z.strictObject({
  before: queryInt(1).optional(),
  around: chatIdSchema.optional(),
  limit: queryInt(1, CHAT_LIMITS.historyLimitMax).optional(),
});
export type ChatMessagesQuery = z.infer<typeof chatMessagesQuerySchema>;
export const chatMessagesResponseSchema = chatHistoryOutputSchema;

/** `GET /api/chat/search?q=&limit=`. */
export const chatSearchQuerySchema = z.strictObject({
  q: z.string().min(1).max(CHAT_LIMITS.searchQueryMax),
  limit: queryInt(1, CHAT_LIMITS.searchLimitMax).optional(),
});
export type ChatSearchQuery = z.infer<typeof chatSearchQuerySchema>;
export const chatSearchResponseSchema = chatSearchOutputSchema;

/** `GET /api/chat/state`, `GET /api/chat/commands`, `POST /api/chat/cancel`, `POST /api/chat/new`: the assistant's answers. */
export const chatStateResponseSchema = chatStateOutputSchema;
export const chatCommandsResponseSchema = chatCommandsOutputSchema;
export const chatCancelResponseSchema = chatCancelOutputSchema;
export const chatNewConversationResponseSchema = chatNewConversationOutputSchema;

/** `POST /api/chat/approvals/:id/decision` `{ decision }`: `{ state }`; a second decision is `already_resolved`. */
export const chatApprovalDecisionBodySchema = z.strictObject({ decision: z.enum(CHAT_APPROVAL_DECISIONS) });
export type ChatApprovalDecisionBody = z.infer<typeof chatApprovalDecisionBodySchema>;
export const chatApprovalDecisionResponseSchema = chatApprovalDecideOutputSchema;

/** `POST /api/chat/gates/:id/code` `{ code }`: `{ result, attemptsLeft }`. The code is never logged or stored. */
export const chatGateCodeBodySchema = z.strictObject({ code: gateCodeSchema });
export type ChatGateCodeBody = z.infer<typeof chatGateCodeBodySchema>;
export const chatGateCodeResponseSchema = chatGateSubmitOutputSchema;

/** `GET`, `PUT` and `DELETE /api/chat/summary`; the answer is `{ summary }`. */
export const chatSummaryPutBodySchema = chatSummarySetInputSchema;
export const chatSummaryResponseSchema = chatSummaryOutputSchema;

/** `POST` and `DELETE /api/chat/messages/:id/pin`: `{ pins }`. */
export const chatPinResponseSchema = chatPinOutputSchema;

/** `PUT` and `DELETE /api/chat/messages/:id/flags/:flag`: `{ messageId, flags }`; the flag is one of `CHAT_FLAGS`. */
export const chatFlagParamsSchema = z.strictObject({ id: chatIdSchema, flag: chatFlagSchema });
export type ChatFlagParams = z.infer<typeof chatFlagParamsSchema>;
export const chatFlagResponseSchema = chatFlagOutputSchema;

/** `GET /api/chat/flagged?flag=&limit=`: `{ results }`, the messages with that flag, newest first. */
export const chatFlaggedQuerySchema = z.strictObject({
  flag: chatFlagSchema,
  limit: queryInt(1, CHAT_LIMITS.searchLimitMax).optional(),
});
export type ChatFlaggedQuery = z.infer<typeof chatFlaggedQuerySchema>;
export const chatFlaggedResponseSchema = chatFlaggedOutputSchema;

/**
 * `POST /api/chat/files?recorded=1` (multipart, streamed to the assistant): `{ file }`. `recorded=1` is sent only by the
 * recorder of the chat, for audio captured from the microphone.
 */
export const chatFilesPostQuerySchema = z.strictObject({
  recorded: z.enum(["1"]).optional(),
});
export type ChatFilesPostQuery = z.infer<typeof chatFilesPostQuerySchema>;
/** The answer of the same route. */
export const chatFilesPostResponseSchema = z.object({ file: fileRefSchema });

/** `GET /api/chat/files?direction=&before=&limit=`. */
export const chatFilesQuerySchema = z.strictObject({
  direction: z.enum(CHAT_FILE_DIRECTIONS),
  before: queryInt(0).optional(),
  limit: queryInt(1, CHAT_LIMITS.fileListLimitMax).optional(),
});
export type ChatFilesQuery = z.infer<typeof chatFilesQuerySchema>;
export const chatFilesResponseSchema = chatFileListOutputSchema;

/**
 * `GET /api/chat/files/:id`: the bytes, with `Content-Disposition: attachment` and `nosniff`. Auth is the owner cookie
 * or `?token=` from the link route. `inline=1` serves audio for the player's `media` requests only.
 */
export const chatFileDownloadQuerySchema = z.strictObject({
  token: z.string().min(1).optional(),
  inline: z.enum(["1"]).optional(),
});
export type ChatFileDownloadQuery = z.infer<typeof chatFileDownloadQuerySchema>;

/** `GET /api/chat/files/:id/link`: `{ url, expiresAt }`, valid five minutes for one file and one conversation. */
export const chatFileLinkResponseSchema = z.object({
  url: z.string().min(1),
  expiresAt: epochMsSchema,
});
export type ChatFileLinkResponse = z.infer<typeof chatFileLinkResponseSchema>;

/** `POST /api/chat/files/cleanup`: the body and answer of `chatFileCleanup`. */
export const chatFilesCleanupBodySchema = chatFileCleanupInputSchema;
export const chatFilesCleanupResponseSchema = chatFileCleanupOutputSchema;

/** `GET /api/stream?lastEventId=`: the same as the `Last-Event-ID` header; the header wins when both are present. */
export const chatStreamQuerySchema = z.strictObject({
  lastEventId: queryInt(0).optional(),
});
export type ChatStreamQuery = z.infer<typeof chatStreamQuerySchema>;
