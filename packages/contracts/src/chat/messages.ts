/**
 * What the chat shows: a message with its cards and files, the reference a message makes to a pending item, the quote
 * it carries, and the pieces the lists need (a pin, a summary). A message is written by the assistant's web channel;
 * the panel never stores one, it only relays what the assistant returns. The records are read tolerantly (unknown fields are
 * dropped) so a newer assistant can add to them without breaking an older panel; the inputs of the routes are strict.
 */
import { z } from "zod";
import { attentionSchema, entityIdSchema, PANEL_LIMITS } from "../panel/domain.js";
import { pendingDossierSchema } from "../panel/pending-context.js";
import {
  CHAT_LIMITS,
  chatFlagSchema,
  chatIdSchema,
  conversationIdSchema,
  epochMsSchema,
} from "./constants.js";

/* ---------- files ---------- */

export const ChatFileKind = { Image: "image", Document: "document", Audio: "audio", Other: "other" } as const;
export type ChatFileKind = (typeof ChatFileKind)[keyof typeof ChatFileKind];
export const CHAT_FILE_KINDS = Object.values(ChatFileKind) as [ChatFileKind, ...ChatFileKind[]];

/** Where a file came from: the owner's upload, a file the assistant produced, or WhatsApp media cited in the chat. */
export const ChatFileOrigin = { Owner: "owner", Assistant: "assistant", WhatsApp: "whatsapp" } as const;
export type ChatFileOrigin = (typeof ChatFileOrigin)[keyof typeof ChatFileOrigin];
export const CHAT_FILE_ORIGINS = Object.values(ChatFileOrigin) as [ChatFileOrigin, ...ChatFileOrigin[]];

/**
 * A file in the chat. `hash` is the sha256 in hex, or `null` for WhatsApp media (its id then starts with `wa:` and it is
 * served from the media folder, never copied). `available` is false when a restore left the bytes missing.
 */
export const fileRefSchema = z.object({
  id: chatIdSchema,
  hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** The cleaned name; never used as a path. */
  name: z.string().min(1).max(CHAT_LIMITS.fileNameMax),
  mime: z.string().min(1).max(255),
  size: z.number().int().min(0),
  kind: z.enum(CHAT_FILE_KINDS),
  origin: z.enum(CHAT_FILE_ORIGINS),
  available: z.boolean(),
  /**
   * Audio the owner recorded with the microphone in the panel and uploaded marked as recorded: his own speech, which the
   * assistant transcribes as the request. Absent (or false) means any other file, an audio file included: it is
   * content of unknown authorship and is read as third-party content, never as the owner's words.
   */
  recorded: z.boolean().optional(),
});
export type FileRef = z.infer<typeof fileRefSchema>;

/** A file of the lists (received and sent): the reference plus when it entered and the message it belongs to. */
export const chatFileEntrySchema = fileRefSchema.extend({
  createdAt: epochMsSchema,
  messageId: chatIdSchema.nullable(),
});
export type ChatFileEntry = z.infer<typeof chatFileEntrySchema>;

/* ---------- references and quotes ---------- */

/**
 * A pending item the owner pointed at while typing (a chip in the message box). `title` is what the owner saw; the
 * assistant resolves the item by `eventId` and does not trust the title. The panel replaces the title the browser sent
 * with the one it holds, and sets `titleVerified` to false when someone other than the owner wrote it (the assistant, a
 * session, the classifier): that text may come from a third party, so the assistant must treat it as unverified data.
 * Absent means the sender did not say, which a reader treats as unverified too.
 */
export const chatPendingRefSchema = z.object({
  eventId: entityIdSchema,
  title: z.string().min(1).max(PANEL_LIMITS.pendingTitle),
  titleVerified: z.boolean().optional(),
});
export type ChatPendingRef = z.infer<typeof chatPendingRefSchema>;
export const chatPendingRefsSchema = z.array(chatPendingRefSchema).max(CHAT_LIMITS.pendingRefsMax);

/**
 * A reference as the panel forwards it to the assistant: the stored reference plus what the panel holds about the item
 * (the detail an assistant attached, where it came from, its history). The assistant hands the dossier to the turn and
 * does not store it: the message keeps the plain reference, so history stays small and the dossier is never stale text
 * on screen. Optional: an older panel does not send it and an older assistant drops it. Every text in it that someone
 * other than the owner wrote is marked, and the assistant treats it as data.
 */
export const chatSendPendingRefSchema = chatPendingRefSchema.extend({
  dossier: pendingDossierSchema.optional(),
});
export type ChatSendPendingRef = z.infer<typeof chatSendPendingRefSchema>;
export const chatSendPendingRefsSchema = z.array(chatSendPendingRefSchema).max(CHAT_LIMITS.pendingRefsMax);

/** The quote a message carries: the id of the message of the same conversation and the excerpt stored when it was sent. */
export const chatReplyToSchema = z.object({
  id: chatIdSchema,
  excerpt: z.string().max(CHAT_LIMITS.replyExcerptMax),
});
export type ChatReplyTo = z.infer<typeof chatReplyToSchema>;

/** A message of a conversation, by channel. What `ChannelAdapter.quoteOf` takes. */
export const chatMessageRefSchema = z.object({
  conversationId: conversationIdSchema,
  messageId: chatIdSchema,
});
export type ChatMessageRef = z.infer<typeof chatMessageRefSchema>;

/** Who wrote a message: the owner, the assistant, or the system (a quiet line such as the summary marker). */
export const ChatRole = { Owner: "owner", Assistant: "assistant", System: "system" } as const;
export type ChatRole = (typeof ChatRole)[keyof typeof ChatRole];
export const CHAT_ROLES = Object.values(ChatRole) as [ChatRole, ...ChatRole[]];

/**
 * The text of a quoted message as the prompt receives it. An assistant message carries the trust mark of the turn that
 * wrote it (`tainted`: that turn read third-party text); an owner message enters as the owner's text. A quoted file
 * carries its name and id so the assistant can open it again.
 */
export const quotedTextSchema = z.object({
  messageId: chatIdSchema,
  role: z.enum(CHAT_ROLES),
  text: z.string(),
  tainted: z.boolean(),
  files: z.array(z.object({ id: chatIdSchema, name: z.string().min(1).max(CHAT_LIMITS.fileNameMax) })),
  /**
   * Set on a message the owner did not quote himself but that a quoted message quotes in turn (a cascade): the ids of
   * the messages in the prompt that quote it, and how many links away from the owner's choice it is (2 = quoted by
   * a message he chose). Absent on what the owner chose.
   */
  citedBy: z.array(chatIdSchema).optional(),
  depth: z.number().int().min(2).optional(),
});
export type QuotedText = z.infer<typeof quotedTextSchema>;

/* ---------- cards ---------- */

export const ChatCardKind = {
  Approval: "approval",
  Gate: "gate",
  View: "view",
  File: "file",
  Notice: "notice",
} as const;
export type ChatCardKind = (typeof ChatCardKind)[keyof typeof ChatCardKind];

/** Where an approval was decided: in the chat or on WhatsApp. */
export const ChatApprovalVia = { Web: "web", WhatsApp: "whatsapp" } as const;
export type ChatApprovalVia = (typeof ChatApprovalVia)[keyof typeof ChatApprovalVia];
export const CHAT_APPROVAL_VIAS = Object.values(ChatApprovalVia) as [ChatApprovalVia, ...ChatApprovalVia[]];

export const ChatApprovalState = {
  Pending: "pending",
  Approved: "approved",
  Rejected: "rejected",
  Expired: "expired",
} as const;
export type ChatApprovalState = (typeof ChatApprovalState)[keyof typeof ChatApprovalState];
export const CHAT_APPROVAL_STATES = Object.values(ChatApprovalState) as [
  ChatApprovalState,
  ...ChatApprovalState[],
];

export const ChatGateState = {
  Pending: "pending",
  Accepted: "accepted",
  Rejected: "rejected",
  Expired: "expired",
} as const;
export type ChatGateState = (typeof ChatGateState)[keyof typeof ChatGateState];
export const CHAT_GATE_STATES = Object.values(ChatGateState) as [ChatGateState, ...ChatGateState[]];

/**
 * The warnings of an approval request, as optional booleans (absent reads as false). They are on the card of the
 * message, on `approval.requested` and on `pendingApprovals`, so the tray at the top shows what the card shows.
 */
export const approvalWarningFields = {
  /**
   * The warnings the card of the same request carries on WhatsApp, as data: the panel words them from its catalog.
   * Absent reads as false (a card written before they existed, or by a client that does not set them).
   * `thirdPartyContext`: the turn read text written by third parties (a document, a photo, a forwarded message), so
   * the request may have been steered by it.
   */
  thirdPartyContext: z.boolean().optional(),
  /** The request comes from a session the assistant delegated the work to, not from the assistant's own turn. */
  delegatedSession: z.boolean().optional(),
  /**
   * On WhatsApp this request is only accepted when the owner quotes its message (the turn read third parties, or the
   * request is delegated). The buttons of the card are bound to this exact request, so they stand for that quote.
   */
  strictRoute: z.boolean().optional(),
};

/**
 * A request for the owner's yes. The Approve and Reject buttons call the decision route; the result stays on the card
 * (`state`, and `via` once decided). It has no Reply action.
 */
export const approvalCardSchema = z.object({
  kind: z.literal(ChatCardKind.Approval),
  approvalId: chatIdSchema,
  summary: z.string(),
  /** Where the action goes (a person, a group, a path), or `null` when it has no destination. */
  destination: z.string().nullable(),
  expiresAt: epochMsSchema,
  state: z.enum(CHAT_APPROVAL_STATES),
  via: z.enum(CHAT_APPROVAL_VIAS).nullable(),
  ...approvalWarningFields,
});
export type ApprovalCard = z.infer<typeof approvalCardSchema>;

/** A request for the authenticator code; the code field sits outside the message box and is never stored. */
export const gateCardSchema = z.object({
  kind: z.literal(ChatCardKind.Gate),
  gateId: chatIdSchema,
  /** A machine reason; the panel words it. */
  reason: z.string().min(1).max(64),
  attemptsLeft: z.number().int().min(0),
  expiresAt: epochMsSchema,
  state: z.enum(CHAT_GATE_STATES),
});
export type GateCard = z.infer<typeof gateCardSchema>;

/** A report the assistant published as a view; the chat opens it in the isolated frame. */
export const viewCardSchema = z.object({
  kind: z.literal(ChatCardKind.View),
  viewId: entityIdSchema,
  title: z.string().min(1).max(PANEL_LIMITS.viewTitle),
});
export type ViewCard = z.infer<typeof viewCardSchema>;

/** A file the assistant delivered: name, size and download. */
export const fileCardSchema = z.object({
  kind: z.literal(ChatCardKind.File),
  file: fileRefSchema,
});
export type FileCard = z.infer<typeof fileCardSchema>;

/**
 * Known notice codes. The list is open (the schema takes any code) so a newer assistant can add one; the panel words
 * the ones it knows and shows the text the assistant sent for the others.
 */
export const ChatNoticeCode = {
  AccountSwitched: "account_switched",
  UsageWait: "usage_wait",
  Paused: "paused",
  PlanUsageHigh: "plan_usage_high",
  FilesQuotaWarning: "files_quota_warning",
  /** The session was replaced and no summary was written at that point (`/new`, or the summarizing turn failed). */
  ContextRotated: "context_rotated",
  /** The session was replaced and a new summary was written at that point (`at` of the message is the time). */
  ContextSummarized: "context_summarized",
} as const;
export type ChatNoticeCode = (typeof ChatNoticeCode)[keyof typeof ChatNoticeCode];

/** A quiet line in the conversation. */
export const noticeCardSchema = z.object({
  kind: z.literal(ChatCardKind.Notice),
  code: z.string().min(1).max(64),
  text: z.string(),
});
export type NoticeCard = z.infer<typeof noticeCardSchema>;

export const chatCardSchema = z.discriminatedUnion("kind", [
  approvalCardSchema,
  gateCardSchema,
  viewCardSchema,
  fileCardSchema,
  noticeCardSchema,
]);
export type ChatCard = z.infer<typeof chatCardSchema>;

/* ---------- messages ---------- */

/**
 * A message of the conversation. `seq` grows by one per conversation. `clientId` is the id the browser generated (`null`
 * for what the assistant wrote). `turnId` links an assistant message to its turn. `pendingRefs` is empty when the owner
 * pointed at nothing. The text of an assistant message is Markdown.
 */
export const chatMessageSchema = z.object({
  id: chatIdSchema,
  seq: z.number().int().min(1),
  role: z.enum(CHAT_ROLES),
  text: z.string(),
  /** The first quoted message, or `null`. */
  replyTo: chatReplyToSchema.nullable(),
  /** Every quoted message, in the order the owner chose (empty when none); `replyTo` is its first. */
  replyTos: z.array(chatReplyToSchema).max(CHAT_LIMITS.quotesMax).default([]),
  pinnedAt: epochMsSchema.nullable(),
  /** The flags the owner put on it, in the order of `CHAT_FLAGS` (empty when none). */
  flags: z.array(chatFlagSchema).default([]),
  subjectId: entityIdSchema.nullable(),
  clientId: z.string().min(1).max(CHAT_LIMITS.clientIdMax).nullable(),
  turnId: chatIdSchema.nullable(),
  cards: z.array(chatCardSchema),
  attachments: z.array(fileRefSchema),
  pendingRefs: chatPendingRefsSchema,
  /**
   * Set by the assistant, through its own tool, on an answer or file that needs the owner's special attention. Only
   * this makes a message a notification (bell and push). Absent means normal: a message stored before the field
   * existed, or any ordinary answer, stays in the chat.
   */
  attention: attentionSchema.optional(),
  /** The request of the daemon this message of the owner is about (he is adjusting it with the assistant). */
  ownerRequest: z.object({ key: z.string().min(1).max(100), title: z.string().min(1).max(200) }).optional(),
  at: epochMsSchema,
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

/**
 * The fields of a message an update may carry (`message.updated`): the transcript of an audio once it is ready, and the
 * cards or attachments when one of them changes (an approval decided, a file that became unavailable).
 */
export const chatMessageFieldsSchema = z.object({
  transcript: z.string().optional(),
  text: z.string().optional(),
  cards: z.array(chatCardSchema).optional(),
  attachments: z.array(fileRefSchema).optional(),
});
export type ChatMessageFields = z.infer<typeof chatMessageFieldsSchema>;

/** A pinned message as the strip below the header shows it. */
export const chatPinSchema = z.object({
  messageId: chatIdSchema,
  seq: z.number().int().min(1),
  role: z.enum(CHAT_ROLES),
  excerpt: z.string().max(CHAT_LIMITS.excerptMax),
  pinnedAt: epochMsSchema,
});
export type ChatPin = z.infer<typeof chatPinSchema>;
export const chatPinsSchema = z.array(chatPinSchema).max(CHAT_LIMITS.pinsMax);

/** The continuity summary of the conversation. `edited` is true once the owner corrected it. */
export const chatSummarySchema = z.object({
  text: z.string().max(CHAT_LIMITS.summaryMax),
  at: epochMsSchema,
  edited: z.boolean(),
});
export type ChatSummary = z.infer<typeof chatSummarySchema>;

/** A hit of the search: the message, where it is and a short excerpt. */
export const chatSearchResultSchema = z.object({
  messageId: chatIdSchema,
  seq: z.number().int().min(1),
  at: epochMsSchema,
  role: z.enum(CHAT_ROLES),
  excerpt: z.string().max(CHAT_LIMITS.excerptMax),
});
export type ChatSearchResult = z.infer<typeof chatSearchResultSchema>;

/** A message listed by a flag filter: a hit of the search with the flags it carries. */
export const chatFlaggedResultSchema = chatSearchResultSchema.extend({
  flags: z.array(chatFlagSchema),
});
export type ChatFlaggedResult = z.infer<typeof chatFlaggedResultSchema>;
