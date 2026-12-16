/**
 * The chat events. One definition serves three wires: the journal of the assistant, the NDJSON stream the daemon gives
 * the panel (`GET /stream/chat-events`) and the `chat` events of the panel's SSE stream (`GET /api/stream`). The envelope
 * is `{ id, at, conversationId: "web", type, ... }`; `id` grows by one per conversation, except on `assistant.snapshot`,
 * which does not take a new id and carries the id of the last stored event (0 when none exists yet).
 */
import { z } from "zod";
import {
  CHAT_LIMITS,
  chatFlagSchema,
  chatIdSchema,
  epochMsSchema,
  WEB_CONVERSATION_ID,
} from "./constants.js";
import {
  approvalWarningFields,
  CHAT_APPROVAL_VIAS,
  chatMessageFieldsSchema,
  chatMessageSchema,
  fileRefSchema,
} from "./messages.js";

export const ChatEventType = {
  MessageAccepted: "message.accepted",
  MessageUpdated: "message.updated",
  TurnQueued: "turn.queued",
  TurnStarted: "turn.started",
  AssistantDelta: "assistant.delta",
  AssistantSnapshot: "assistant.snapshot",
  AssistantMessage: "assistant.message",
  ToolStarted: "tool.started",
  ToolFinished: "tool.finished",
  ApprovalRequested: "approval.requested",
  ApprovalResolved: "approval.resolved",
  GateRequested: "gate.requested",
  GateResolved: "gate.resolved",
  FileReady: "file.ready",
  Notice: "notice",
  TurnFinished: "turn.finished",
  TurnFailed: "turn.failed",
  ContextRotated: "context.rotated",
  MessagePinned: "message.pinned",
  MessageUnpinned: "message.unpinned",
  MessageFlagged: "message.flagged",
  SummaryUpdated: "summary.updated",
} as const;
export type ChatEventType = (typeof ChatEventType)[keyof typeof ChatEventType];
export const CHAT_EVENT_TYPES = Object.values(ChatEventType) as [ChatEventType, ...ChatEventType[]];

/** Why a turn ended without finishing. */
export const ChatTurnFailReason = {
  Cancelled: "cancelled",
  Timeout: "timeout",
  Limit: "limit",
  Error: "error",
} as const;
export type ChatTurnFailReason = (typeof ChatTurnFailReason)[keyof typeof ChatTurnFailReason];
export const CHAT_TURN_FAIL_REASONS = Object.values(ChatTurnFailReason) as [
  ChatTurnFailReason,
  ...ChatTurnFailReason[],
];

/** How an approval ended. */
export const ChatApprovalOutcome = {
  Approved: "approved",
  Rejected: "rejected",
  Expired: "expired",
} as const;
export type ChatApprovalOutcome = (typeof ChatApprovalOutcome)[keyof typeof ChatApprovalOutcome];
export const CHAT_APPROVAL_OUTCOMES = Object.values(ChatApprovalOutcome) as [
  ChatApprovalOutcome,
  ...ChatApprovalOutcome[],
];

/** How a gate ended. */
export const ChatGateOutcome = { Accepted: "accepted", Rejected: "rejected", Expired: "expired" } as const;
export type ChatGateOutcome = (typeof ChatGateOutcome)[keyof typeof ChatGateOutcome];
export const CHAT_GATE_OUTCOMES = Object.values(ChatGateOutcome) as [ChatGateOutcome, ...ChatGateOutcome[]];

/** Fields every event carries. */
const envelope = {
  id: z.number().int().min(0),
  at: epochMsSchema,
  conversationId: z.literal(WEB_CONVERSATION_ID),
};

const event = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ ...envelope, type: z.literal(type), ...shape });

const turnId = chatIdSchema;

export const messageAcceptedEventSchema = event(ChatEventType.MessageAccepted, {
  /** With `replyTo` when the message quotes another. */
  message: chatMessageSchema,
  clientId: z.string().min(1).max(CHAT_LIMITS.clientIdMax),
});

export const messageUpdatedEventSchema = event(ChatEventType.MessageUpdated, {
  messageId: chatIdSchema,
  fields: chatMessageFieldsSchema,
});

export const turnQueuedEventSchema = event(ChatEventType.TurnQueued, {
  turnId,
  /** How many turns are ahead, counting the one running; 1 means one ahead. */
  position: z.number().int().min(1),
});

export const turnStartedEventSchema = event(ChatEventType.TurnStarted, { turnId });

/** Text appended since the previous delta, batched; `offset` is where it starts, in UTF-16 code units (the length of a JS string). */
export const assistantDeltaEventSchema = event(ChatEventType.AssistantDelta, {
  turnId,
  offset: z.number().int().min(0),
  text: z.string(),
});

/** The full text so far, sent to a client that connects or resumes in the middle of a turn. Takes no new id. */
export const assistantSnapshotEventSchema = event(ChatEventType.AssistantSnapshot, {
  turnId,
  text: z.string(),
});

/** The final Markdown and cards; it replaces the deltas. */
export const assistantMessageEventSchema = event(ChatEventType.AssistantMessage, {
  turnId,
  message: chatMessageSchema,
});

/** `label` is readable and localized by the assistant; it never carries arguments or content. */
export const toolStartedEventSchema = event(ChatEventType.ToolStarted, {
  turnId,
  toolCallId: chatIdSchema,
  tool: z.string().min(1).max(128),
  label: z.string(),
});

export const toolFinishedEventSchema = event(ChatEventType.ToolFinished, {
  turnId,
  toolCallId: chatIdSchema,
  ok: z.boolean(),
  durationMs: z.number().int().min(0),
});

export const approvalRequestedEventSchema = event(ChatEventType.ApprovalRequested, {
  approvalId: chatIdSchema,
  summary: z.string(),
  destination: z.string().nullable(),
  expiresAt: epochMsSchema,
  messageId: chatIdSchema,
  ...approvalWarningFields,
});

/** `via` is `null` when nobody decided (the approval expired). */
export const approvalResolvedEventSchema = event(ChatEventType.ApprovalResolved, {
  approvalId: chatIdSchema,
  decision: z.enum(CHAT_APPROVAL_OUTCOMES),
  via: z.enum(CHAT_APPROVAL_VIAS).nullable(),
});

export const gateRequestedEventSchema = event(ChatEventType.GateRequested, {
  gateId: chatIdSchema,
  reason: z.string().min(1).max(64),
  attemptsLeft: z.number().int().min(0),
  expiresAt: epochMsSchema,
});

export const gateResolvedEventSchema = event(ChatEventType.GateResolved, {
  gateId: chatIdSchema,
  result: z.enum(CHAT_GATE_OUTCOMES),
});

export const fileReadyEventSchema = event(ChatEventType.FileReady, {
  messageId: chatIdSchema,
  file: fileRefSchema,
});

export const noticeEventSchema = event(ChatEventType.Notice, {
  code: z.string().min(1).max(64),
  text: z.string(),
});

export const turnFinishedEventSchema = event(ChatEventType.TurnFinished, {
  turnId,
  durationMs: z.number().int().min(0),
});

export const turnFailedEventSchema = event(ChatEventType.TurnFailed, {
  turnId,
  reason: z.enum(CHAT_TURN_FAIL_REASONS),
});

/**
 * The session was replaced. `summaryAt` is when a new summary was written at this rotation, or `null` when none was
 * (`/new`, or the summarizing turn failed): the summary the conversation already had, if any, is `chatState.summary`.
 */
export const contextRotatedEventSchema = event(ChatEventType.ContextRotated, {
  summaryAt: epochMsSchema.nullable(),
});

export const messagePinnedEventSchema = event(ChatEventType.MessagePinned, { messageId: chatIdSchema });
export const messageUnpinnedEventSchema = event(ChatEventType.MessageUnpinned, { messageId: chatIdSchema });

/** The flags of a message changed; `flags` is the whole set it has now, so a repeated event changes nothing. */
export const messageFlaggedEventSchema = event(ChatEventType.MessageFlagged, {
  messageId: chatIdSchema,
  flags: z.array(chatFlagSchema),
});

export const summaryUpdatedEventSchema = event(ChatEventType.SummaryUpdated, { at: epochMsSchema });

const eventVariants = [
  messageAcceptedEventSchema,
  messageUpdatedEventSchema,
  turnQueuedEventSchema,
  turnStartedEventSchema,
  assistantDeltaEventSchema,
  assistantSnapshotEventSchema,
  assistantMessageEventSchema,
  toolStartedEventSchema,
  toolFinishedEventSchema,
  approvalRequestedEventSchema,
  approvalResolvedEventSchema,
  gateRequestedEventSchema,
  gateResolvedEventSchema,
  fileReadyEventSchema,
  noticeEventSchema,
  turnFinishedEventSchema,
  turnFailedEventSchema,
  contextRotatedEventSchema,
  messagePinnedEventSchema,
  messageUnpinnedEventSchema,
  messageFlaggedEventSchema,
  summaryUpdatedEventSchema,
] as const;

/** Any chat event (the `data` of an SSE `chat` event and one line of the daemon stream, ping aside). */
export const chatEventSchema = z.discriminatedUnion("type", eventVariants);
export type ChatEvent = z.infer<typeof chatEventSchema>;

/** The keep-alive line of the daemon stream. */
export const chatPingSchema = z.object({ type: z.literal("ping") });
export type ChatPing = z.infer<typeof chatPingSchema>;

/**
 * One line of `GET /stream/chat-events` (NDJSON): the replayed events, one `assistant.snapshot` when a turn is running,
 * then live events and a `ping` every 15 seconds.
 */
export const chatStreamLineSchema = z.discriminatedUnion("type", [...eventVariants, chatPingSchema]);
export type ChatStreamLine = z.infer<typeof chatStreamLineSchema>;

/** Events that carry the text of a turn and are not stored one by one in the journal. */
export const CHAT_UNSTORED_EVENT_TYPES: readonly ChatEventType[] = [
  ChatEventType.AssistantDelta,
  ChatEventType.AssistantSnapshot,
];

/** The part of an event that depends on its type, for code that builds an event before the journal gives it an id. */
export type ChatEventBody<T extends ChatEventType = ChatEventType> = T extends ChatEventType
  ? Omit<Extract<ChatEvent, { type: T }>, "id" | "at" | "conversationId">
  : never;
