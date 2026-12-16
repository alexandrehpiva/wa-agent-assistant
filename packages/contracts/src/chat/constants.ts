/**
 * Identifiers and limits of the chat: the channels the assistant talks through, the conversation each one owns, and the
 * numbers both sides (the assistant and the panel) check against. Values that people see are not here: the panel
 * and the assistant keep their own catalogs.
 */
import { z } from "zod";

/** The channels the assistant talks through. */
export const ChannelId = { WhatsApp: "whatsapp", Web: "web" } as const;
export type ChannelId = (typeof ChannelId)[keyof typeof ChannelId];
export const CHANNEL_IDS = Object.values(ChannelId) as [ChannelId, ...ChannelId[]];
export const channelIdSchema = z.enum(CHANNEL_IDS);

/** One conversation per channel; the id of a conversation is the id of its channel. */
export const ConversationId = ChannelId;
export type ConversationId = ChannelId;
export const CONVERSATION_IDS = CHANNEL_IDS;
export const conversationIdSchema = channelIdSchema;

/** The only conversation the panel reads and writes. */
export const WEB_CONVERSATION_ID = ChannelId.Web;

/**
 * The flags the owner can put on a message, a closed list: the only place that defines them, so a new one is one line
 * here (and its words in the panel's catalog). The values are what is stored and sent; the panel words them.
 */
export const ChatFlag = {
  Important: "important",
  FollowUp: "follow_up",
  Decision: "decision",
  Track: "track",
  Resolved: "resolved",
} as const;
export type ChatFlag = (typeof ChatFlag)[keyof typeof ChatFlag];
/** In the order the menu, the filter and a message list them. */
export const CHAT_FLAGS = Object.values(ChatFlag) as [ChatFlag, ...ChatFlag[]];
export const chatFlagSchema = z.enum(CHAT_FLAGS);

/** Limits checked by the assistant on every entry and by the panel before it forwards one. */
export const CHAT_LIMITS = {
  /** Characters of one message the owner sends. */
  textMax: 8000,
  /** Characters of the id the browser generates for a message (`clientId`). */
  clientIdMax: 64,
  /** Files attached to one message. */
  attachmentsMax: 10,
  /** Pinned messages at once. */
  pinsMax: 3,
  /** Pending items one message may point to. */
  pendingRefsMax: 5,
  /** Messages one message may quote at once. */
  quotesMax: 20,
  /** How many links a cascade of quotes is followed (the owner's choice is link 1) and how many messages it may add. */
  quoteDepthMax: 3,
  quoteCascadeMax: 20,
  /** Characters of one page of `wa_chat_get_message`: default and ceiling (the page says where the next one starts). */
  readMessagePageDefault: 20_000,
  readMessagePageMax: 40_000,
  /** Characters of the excerpt stored with a quote. */
  replyExcerptMax: 300,
  /** Messages per history page: default and ceiling. */
  historyLimitDefault: 50,
  historyLimitMax: 100,
  /** Search query length and results per search: default and ceiling. */
  searchQueryMax: 200,
  searchLimitDefault: 20,
  searchLimitMax: 50,
  /** Characters of an excerpt in a search result or a pin. */
  excerptMax: 300,
  /** The largest summary the owner may save (the setting `assistant.continuity.maxSummaryChars` is at most this). */
  summaryMax: 8000,
  /** Digits of the authenticator code a gate card asks for. */
  gateCodeLength: 6,
  /** Files per page of the file list: default and ceiling. */
  fileListLimitDefault: 50,
  fileListLimitMax: 200,
  /** Characters of a file name the daemon accepts in the upload query. */
  fileNameMax: 255,
} as const;

/** Timing and sizes of the streams. Milliseconds unless the name says otherwise. */
export const CHAT_STREAM = {
  /** `{ "type": "ping" }` on the daemon stream. */
  daemonPingMs: 15_000,
  /** SSE heartbeat comment from the panel. */
  sseHeartbeatMs: 25_000,
  /** `retry:` the panel sends so the browser reconnects after this long. */
  sseRetryMs: 3_000,
  /** Text deltas are batched this long before they go out. */
  deltaBatchMs: 80,
  /** A browser connection with more than this pending is disconnected and resumes by id. */
  pendingCeilingBytes: 1_048_576,
  /** Extra bytes a connection may hold unread while the backlog of its resume is written (a healthy client is not cut for it). */
  sseResumeAllowanceBytes: 8_388_608,
  /** Events the panel relay keeps to serve a reconnection without asking the assistant. */
  relayRingSize: 1000,
  /** Days the assistant keeps structural events in the journal. */
  journalRetentionDays: 7,
  /** Open-tab count refreshed this often even when it did not change; stale after `presenceStaleMs`. */
  presenceRefreshMs: 30_000,
  presenceStaleMs: 90_000,
  presenceDebounceMs: 2_000,
} as const;

/** How long a signed download link lives. */
export const CHAT_FILE_LINK_TTL_MS = 5 * 60 * 1000;

/** Prefix of the id of a file that is a WhatsApp media item cited in the chat (`wa:<message id>`). */
export const WHATSAPP_FILE_ID_PREFIX = "wa:";

/** Id of a message, a file, an approval, a gate or a turn. */
export const chatIdSchema = z.string().min(1).max(128);

/** Epoch milliseconds. */
export const epochMsSchema = z.number().int().min(0);

/**
 * What the owner may upload, by kind. The assistant decides from the content of the bytes, never from the name or the
 * type the browser declares; this list is for the screen (the `accept` of the file picker) and for the tests that
 * keep both sides on the same set.
 */
export const CHAT_FILE_ACCEPTED_TYPES = {
  image: ["image/jpeg", "image/png", "image/webp", "image/gif"],
  document: [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/rtf",
    "text/plain",
    "text/csv",
    "application/zip",
  ],
  audio: ["audio/ogg", "audio/webm", "audio/mp4"],
} as const;

/** The most a single file may be, whatever the settings say (the assistant's own download cap). */
export const CHAT_FILE_HARD_MAX_BYTES = 64 * 1024 * 1024;
