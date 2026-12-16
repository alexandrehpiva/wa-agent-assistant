/**
 * The chat routes of the assistant's daemon: `POST /rpc/<method>` for the control calls (the panel acts as the
 * command-line actor; the assistant, session and MCP actors are refused) and the streaming routes beside `/rpc`. The
 * inputs are strict. The outputs are read tolerantly so a newer assistant can add to them.
 */
import { z } from "zod";
import { entityIdSchema } from "../panel/domain.js";
import { ownerRequestKeySchema } from "../panel/notifications.js";
import {
  CHAT_LIMITS,
  chatFlagSchema,
  chatIdSchema,
  epochMsSchema,
  WEB_CONVERSATION_ID,
} from "./constants.js";
import {
  approvalWarningFields,
  CHAT_APPROVAL_STATES,
  chatFileEntrySchema,
  chatFlaggedResultSchema,
  chatMessageSchema,
  chatPinsSchema,
  chatSearchResultSchema,
  chatSendPendingRefsSchema,
  chatSummarySchema,
  fileRefSchema,
} from "./messages.js";

/** RPC method names. The streaming routes are in `CHAT_STREAM_ROUTES`. */
export const CHAT_RPC = {
  send: "chatSend",
  history: "chatHistory",
  search: "chatSearch",
  state: "chatState",
  commands: "chatCommands",
  cancel: "chatCancel",
  approvalDecide: "chatApprovalDecide",
  gateSubmit: "chatGateSubmit",
  newConversation: "chatNewConversation",
  summaryGet: "chatSummaryGet",
  summarySet: "chatSummarySet",
  summaryClear: "chatSummaryClear",
  pin: "chatPin",
  unpin: "chatUnpin",
  flag: "chatFlag",
  unflag: "chatUnflag",
  flagged: "chatFlagged",
  presence: "chatPresence",
  fileList: "chatFileList",
  fileLink: "chatFileLink",
  fileCleanup: "chatFileCleanup",
} as const;
export type ChatRpcMethod = (typeof CHAT_RPC)[keyof typeof CHAT_RPC];
export const CHAT_RPC_METHODS = Object.values(CHAT_RPC) as [ChatRpcMethod, ...ChatRpcMethod[]];

/** The client-generated id of a message; resending the same id never duplicates. */
export const clientIdSchema = z.string().min(1).max(CHAT_LIMITS.clientIdMax);

/** The size of a page of history or of a list. */
const historyLimit = z.number().int().min(1).max(CHAT_LIMITS.historyLimitMax);

/* ---------- send, history, search ---------- */

/**
 * `chatSend`. The text may be empty when files go with it (a voice note's text is its transcript). `pendingRefs` are the
 * pending items the owner pointed at while typing; the assistant resolves them by id.
 */
export const chatSendInputSchema = z.strictObject({
  clientId: clientIdSchema,
  text: z.string().max(CHAT_LIMITS.textMax),
  subjectId: entityIdSchema.optional(),
  /** One quoted message (kept for older callers); `replyToIds` is the list, at most `CHAT_LIMITS.quotesMax`. */
  replyToId: chatIdSchema.optional(),
  replyToIds: z.array(chatIdSchema).max(CHAT_LIMITS.quotesMax).optional(),
  attachmentIds: z.array(chatIdSchema).max(CHAT_LIMITS.attachmentsMax).optional(),
  pendingRefs: chatSendPendingRefsSchema.optional(),
  /**
   * The request of the daemon (see `panel/owner-requests.ts`) the owner is adjusting with the assistant. The daemon checks
   * it against its own records and gives the turn the full context of the request and the instruction to handle it.
   */
  ownerRequestKey: ownerRequestKeySchema.optional(),
});
export type ChatSendInput = z.infer<typeof chatSendInputSchema>;
/** `duplicate` is true when the `clientId` was already taken: the same message comes back and no new turn starts. */
export const chatSendOutputSchema = z.object({ message: chatMessageSchema, duplicate: z.boolean() });
export type ChatSendOutput = z.infer<typeof chatSendOutputSchema>;

/**
 * `chatHistory`: the page before a `seq` (the newest page when absent), or the page around a message (`around` wins
 * when both are given), at most `limit` messages in order of `seq`.
 */
export const chatHistoryInputSchema = z.strictObject({
  before: z.number().int().min(1).optional(),
  around: chatIdSchema.optional(),
  limit: historyLimit.optional(),
});
export type ChatHistoryInput = z.infer<typeof chatHistoryInputSchema>;
export const chatHistoryOutputSchema = z.object({
  messages: z.array(chatMessageSchema),
  hasMoreBefore: z.boolean(),
  hasMoreAfter: z.boolean(),
});
export type ChatHistoryOutput = z.infer<typeof chatHistoryOutputSchema>;

export const chatSearchInputSchema = z.strictObject({
  q: z.string().min(1).max(CHAT_LIMITS.searchQueryMax),
  limit: z.number().int().min(1).max(CHAT_LIMITS.searchLimitMax).optional(),
});
export type ChatSearchInput = z.infer<typeof chatSearchInputSchema>;
export const chatSearchOutputSchema = z.object({ results: z.array(chatSearchResultSchema) });
export type ChatSearchOutput = z.infer<typeof chatSearchOutputSchema>;

/* ---------- state ---------- */

/** What the chat is doing, in the words of the status line. */
export const ChatStatus = {
  Ready: "ready",
  Working: "working",
  Queued: "queued",
  Paused: "paused",
  UsageWait: "usage_wait",
} as const;
export type ChatStatus = (typeof ChatStatus)[keyof typeof ChatStatus];
export const CHAT_STATUSES = Object.values(ChatStatus) as [ChatStatus, ...ChatStatus[]];

/** An approval still waiting for the owner. */
export const pendingApprovalSchema = z.object({
  approvalId: chatIdSchema,
  summary: z.string(),
  destination: z.string().nullable(),
  expiresAt: epochMsSchema,
  messageId: chatIdSchema,
  ...approvalWarningFields,
});
export type PendingApproval = z.infer<typeof pendingApprovalSchema>;

/** A code request still waiting for the owner. */
export const pendingGateSchema = z.object({
  gateId: chatIdSchema,
  reason: z.string().min(1).max(64),
  attemptsLeft: z.number().int().min(0),
  expiresAt: epochMsSchema,
  messageId: chatIdSchema,
});
export type PendingGate = z.infer<typeof pendingGateSchema>;

export const chatStateInputSchema = z.strictObject({});
/**
 * `chatState`. `lastEventId` is where a first connection to the stream resumes from. `queuePosition` and `turnId` are
 * set while a turn of this conversation is queued or running. `contextPercent` is the context use Claude reported at
 * the end of the last turn, or `null` when not reported. `resetAt` is when the usage limit lifts, set while the status
 * is `usage_wait`. `summary` is `null` when the conversation has none.
 */
export const chatStateOutputSchema = z.object({
  lastEventId: z.number().int().min(0),
  status: z.enum(CHAT_STATUSES),
  queuePosition: z.number().int().min(1).nullable(),
  turnId: chatIdSchema.nullable(),
  pins: chatPinsSchema,
  pendingApprovals: z.array(pendingApprovalSchema),
  pendingGate: pendingGateSchema.nullable(),
  contextPercent: z.number().min(0).nullable(),
  summary: z.object({ at: epochMsSchema, edited: z.boolean() }).nullable(),
  resetAt: epochMsSchema.nullable(),
});
export type ChatStateOutput = z.infer<typeof chatStateOutputSchema>;

export const chatCommandSchema = z.object({
  name: z.string().min(1).max(64),
  description: z.string(),
  /** Absent = a command of the assistant itself. */
  kind: z.enum(["command", "skill"]).optional(),
  /** Short label of where a skill comes from (shown next to it). */
  origin: z.string().max(64).optional(),
});
export type ChatCommand = z.infer<typeof chatCommandSchema>;
export const chatCommandsInputSchema = z.strictObject({});
export const chatCommandsOutputSchema = z.object({ commands: z.array(chatCommandSchema) });
export type ChatCommandsOutput = z.infer<typeof chatCommandsOutputSchema>;

/* ---------- control ---------- */

export const chatCancelInputSchema = z.strictObject({});
/** `cancelled` is false when nothing was running or queued. */
export const chatCancelOutputSchema = z.object({ cancelled: z.boolean() });
export type ChatCancelOutput = z.infer<typeof chatCancelOutputSchema>;

export const ChatApprovalDecision = { Approve: "approve", Reject: "reject" } as const;
export type ChatApprovalDecision = (typeof ChatApprovalDecision)[keyof typeof ChatApprovalDecision];
export const CHAT_APPROVAL_DECISIONS = Object.values(ChatApprovalDecision) as [
  ChatApprovalDecision,
  ...ChatApprovalDecision[],
];

export const chatApprovalDecideInputSchema = z.strictObject({
  approvalId: chatIdSchema,
  decision: z.enum(CHAT_APPROVAL_DECISIONS),
});
export type ChatApprovalDecideInput = z.infer<typeof chatApprovalDecideInputSchema>;
/** The state the approval is in after the call. A second decision is the error `already_resolved`, not an output. */
export const chatApprovalDecideOutputSchema = z.object({ state: z.enum(CHAT_APPROVAL_STATES) });
export type ChatApprovalDecideOutput = z.infer<typeof chatApprovalDecideOutputSchema>;

/** The authenticator code: exactly six digits. Never logged, stored or sent to the model. */
export const gateCodeSchema = z.string().regex(new RegExp(`^\\d{${CHAT_LIMITS.gateCodeLength}}$`));

export const chatGateSubmitInputSchema = z.strictObject({ gateId: chatIdSchema, code: gateCodeSchema });
export type ChatGateSubmitInput = z.infer<typeof chatGateSubmitInputSchema>;
export const ChatGateResult = { Accepted: "accepted", Rejected: "rejected" } as const;
export type ChatGateResult = (typeof ChatGateResult)[keyof typeof ChatGateResult];
export const CHAT_GATE_RESULTS = Object.values(ChatGateResult) as [ChatGateResult, ...ChatGateResult[]];
export const chatGateSubmitOutputSchema = z.object({
  result: z.enum(CHAT_GATE_RESULTS),
  attemptsLeft: z.number().int().min(0),
});
export type ChatGateSubmitOutput = z.infer<typeof chatGateSubmitOutputSchema>;

export const chatNewConversationInputSchema = z.strictObject({});
export const chatNewConversationOutputSchema = z.object({ rotatedAt: epochMsSchema });
export type ChatNewConversationOutput = z.infer<typeof chatNewConversationOutputSchema>;

export const chatPresenceInputSchema = z.strictObject({ openTabs: z.number().int().min(0) });
export type ChatPresenceInput = z.infer<typeof chatPresenceInputSchema>;
export const chatPresenceOutputSchema = z.object({});

/* ---------- summary and pins ---------- */

export const chatSummaryGetInputSchema = z.strictObject({});
export const chatSummarySetInputSchema = z.strictObject({
  text: z.string().min(1).max(CHAT_LIMITS.summaryMax),
});
export type ChatSummarySetInput = z.infer<typeof chatSummarySetInputSchema>;
export const chatSummaryClearInputSchema = z.strictObject({});
/** `summary` is `null` when the conversation has none. */
export const chatSummaryOutputSchema = z.object({ summary: chatSummarySchema.nullable() });
export type ChatSummaryOutput = z.infer<typeof chatSummaryOutputSchema>;

export const chatPinInputSchema = z.strictObject({ messageId: chatIdSchema });
export type ChatPinInput = z.infer<typeof chatPinInputSchema>;
export const chatPinOutputSchema = z.object({ pins: chatPinsSchema });
export type ChatPinOutput = z.infer<typeof chatPinOutputSchema>;

/* ---------- flags ---------- */

/** `chatFlag` puts a flag on a message and `chatUnflag` takes it off; both answer with the flags the message now has. */
export const chatFlagInputSchema = z.strictObject({ messageId: chatIdSchema, flag: chatFlagSchema });
export type ChatFlagInput = z.infer<typeof chatFlagInputSchema>;
export const chatFlagOutputSchema = z.object({ messageId: chatIdSchema, flags: z.array(chatFlagSchema) });
export type ChatFlagOutput = z.infer<typeof chatFlagOutputSchema>;

/** `chatFlagged`: the messages that carry a flag, newest first, at most `limit`. */
export const chatFlaggedInputSchema = z.strictObject({
  flag: chatFlagSchema,
  limit: z.number().int().min(1).max(CHAT_LIMITS.searchLimitMax).optional(),
});
export type ChatFlaggedInput = z.infer<typeof chatFlaggedInputSchema>;
export const chatFlaggedOutputSchema = z.object({ results: z.array(chatFlaggedResultSchema) });
export type ChatFlaggedOutput = z.infer<typeof chatFlaggedOutputSchema>;

/* ---------- files ---------- */

export const ChatFileDirection = { Received: "received", Sent: "sent" } as const;
export type ChatFileDirection = (typeof ChatFileDirection)[keyof typeof ChatFileDirection];
export const CHAT_FILE_DIRECTIONS = Object.values(ChatFileDirection) as [
  ChatFileDirection,
  ...ChatFileDirection[],
];

/** `before` is the `createdAt` of the last file of the previous page. */
export const chatFileListInputSchema = z.strictObject({
  direction: z.enum(CHAT_FILE_DIRECTIONS),
  before: epochMsSchema.optional(),
  limit: z.number().int().min(1).max(CHAT_LIMITS.fileListLimitMax).optional(),
});
export type ChatFileListInput = z.infer<typeof chatFileListInputSchema>;
export const chatFileListOutputSchema = z.object({ files: z.array(chatFileEntrySchema) });
export type ChatFileListOutput = z.infer<typeof chatFileListOutputSchema>;

export const chatFileLinkInputSchema = z.strictObject({ fileId: chatIdSchema });
export type ChatFileLinkInput = z.infer<typeof chatFileLinkInputSchema>;
/** The token is signed by the assistant for one file and one conversation and lives five minutes. */
export const chatFileLinkOutputSchema = z.object({ token: z.string().min(1), expiresAt: epochMsSchema });
export type ChatFileLinkOutput = z.infer<typeof chatFileLinkOutputSchema>;

export const chatFileCleanupInputSchema = z.strictObject({
  olderThanDays: z.number().int().min(1),
  dryRun: z.boolean(),
});
export type ChatFileCleanupInput = z.infer<typeof chatFileCleanupInputSchema>;
/** With `dryRun`, what would go; otherwise what went. */
export const chatFileCleanupOutputSchema = z.object({
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
});
export type ChatFileCleanupOutput = z.infer<typeof chatFileCleanupOutputSchema>;

/* ---------- streaming routes of the daemon ---------- */

/** Routes beside `/rpc`, same socket, command-line actor only. */
export const CHAT_STREAM_ROUTES = {
  /** `application/x-ndjson`: the lines are `chatStreamLineSchema`. */
  events: { method: "GET", path: "/stream/chat-events" },
  /** The body is the file bytes; the answer is the `FileRef` as JSON. */
  filePut: { method: "PUT", path: "/stream/chat-files" },
  /** `/stream/chat-files/<id>`: the bytes, honoring `Range`. */
  fileGet: { method: "GET", path: "/stream/chat-files" },
} as const;

/** `GET /stream/chat-events?after=<id>`: replays what came after `after`, then goes live. */
export const chatEventsStreamQuerySchema = z.strictObject({
  after: z.coerce.number().int().min(0).optional(),
});
export type ChatEventsStreamQuery = z.infer<typeof chatEventsStreamQuerySchema>;

/** `PUT /stream/chat-files?name=&conversation=web&recorded=1`; `recorded=1` marks audio recorded in the chat. */
export const chatFilePutQuerySchema = z.strictObject({
  name: z.string().min(1).max(CHAT_LIMITS.fileNameMax),
  conversation: z.literal(WEB_CONVERSATION_ID).default(WEB_CONVERSATION_ID),
  /** `1` only for audio the panel's recorder captured from the microphone; the assistant checks the bytes are audio. */
  recorded: z.enum(["1"]).optional(),
});
export type ChatFilePutQuery = z.infer<typeof chatFilePutQuerySchema>;
/**
 * `GET /stream/chat-files/<id>?token=&inline=`. The panel authenticates the owner itself and leaves `token` out; a
 * download made with a link carries the token the assistant signed, which the assistant checks (one file, one
 * conversation, five minutes). `inline=1` serves audio for the player; every other answer is an attachment.
 */
export const chatFileGetQuerySchema = z.strictObject({
  token: z.string().min(1).optional(),
  inline: z.enum(["1"]).optional(),
});
export type ChatFileGetQuery = z.infer<typeof chatFileGetQuerySchema>;

export const chatFilePutOutputSchema = z.object({ file: fileRefSchema });
export type ChatFilePutOutput = z.infer<typeof chatFilePutOutputSchema>;

/** Every input schema by method, for a router that validates before it dispatches. */
export const CHAT_RPC_INPUT_SCHEMAS = {
  [CHAT_RPC.send]: chatSendInputSchema,
  [CHAT_RPC.history]: chatHistoryInputSchema,
  [CHAT_RPC.search]: chatSearchInputSchema,
  [CHAT_RPC.state]: chatStateInputSchema,
  [CHAT_RPC.commands]: chatCommandsInputSchema,
  [CHAT_RPC.cancel]: chatCancelInputSchema,
  [CHAT_RPC.approvalDecide]: chatApprovalDecideInputSchema,
  [CHAT_RPC.gateSubmit]: chatGateSubmitInputSchema,
  [CHAT_RPC.newConversation]: chatNewConversationInputSchema,
  [CHAT_RPC.summaryGet]: chatSummaryGetInputSchema,
  [CHAT_RPC.summarySet]: chatSummarySetInputSchema,
  [CHAT_RPC.summaryClear]: chatSummaryClearInputSchema,
  [CHAT_RPC.pin]: chatPinInputSchema,
  [CHAT_RPC.unpin]: chatPinInputSchema,
  [CHAT_RPC.flag]: chatFlagInputSchema,
  [CHAT_RPC.unflag]: chatFlagInputSchema,
  [CHAT_RPC.flagged]: chatFlaggedInputSchema,
  [CHAT_RPC.presence]: chatPresenceInputSchema,
  [CHAT_RPC.fileList]: chatFileListInputSchema,
  [CHAT_RPC.fileLink]: chatFileLinkInputSchema,
  [CHAT_RPC.fileCleanup]: chatFileCleanupInputSchema,
} as const satisfies Record<ChatRpcMethod, z.ZodType>;

/** Every output schema by method. */
export const CHAT_RPC_OUTPUT_SCHEMAS = {
  [CHAT_RPC.send]: chatSendOutputSchema,
  [CHAT_RPC.history]: chatHistoryOutputSchema,
  [CHAT_RPC.search]: chatSearchOutputSchema,
  [CHAT_RPC.state]: chatStateOutputSchema,
  [CHAT_RPC.commands]: chatCommandsOutputSchema,
  [CHAT_RPC.cancel]: chatCancelOutputSchema,
  [CHAT_RPC.approvalDecide]: chatApprovalDecideOutputSchema,
  [CHAT_RPC.gateSubmit]: chatGateSubmitOutputSchema,
  [CHAT_RPC.newConversation]: chatNewConversationOutputSchema,
  [CHAT_RPC.summaryGet]: chatSummaryOutputSchema,
  [CHAT_RPC.summarySet]: chatSummaryOutputSchema,
  [CHAT_RPC.summaryClear]: chatSummaryOutputSchema,
  [CHAT_RPC.pin]: chatPinOutputSchema,
  [CHAT_RPC.unpin]: chatPinOutputSchema,
  [CHAT_RPC.flag]: chatFlagOutputSchema,
  [CHAT_RPC.unflag]: chatFlagOutputSchema,
  [CHAT_RPC.flagged]: chatFlaggedOutputSchema,
  [CHAT_RPC.presence]: chatPresenceOutputSchema,
  [CHAT_RPC.fileList]: chatFileListOutputSchema,
  [CHAT_RPC.fileLink]: chatFileLinkOutputSchema,
  [CHAT_RPC.fileCleanup]: chatFileCleanupOutputSchema,
} as const satisfies Record<ChatRpcMethod, z.ZodType>;
