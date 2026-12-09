/**
 * `WaApi` is the single contract exposed to agents. Three implementations:
 *  - `WaService` (src/service): the real logic, lives inside the daemon;
 *  - `DaemonClient` (src/client): talks to the daemon over local HTTP;
 *  - fakes in tests.
 * The MCP server and the CLI only know `WaApi`, never the driver or the store.
 *
 * Every `chat` parameter accepts: a full JID, a phone number (with or without '+', spaces, hyphens),
 * or a name (search; AMBIGUOUS_CHAT error if there is more than one candidate).
 */
import type {
  Alias,
  AuditEntry,
  Chat,
  ConnectionStatus,
  Contact,
  Draft,
  GroupInfo,
  LoginResult,
  Message,
  PolicyConfig,
} from "./types.js";

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page; null when there are no more. */
  nextCursor: string | null;
}

export interface ListChatsInput {
  limit?: number; // default 30, max 200
  cursor?: string;
  unreadOnly?: boolean;
  kind?: "user" | "group" | "all";
  query?: string; // filters by name
}

export interface ListMessagesInput {
  chat: string;
  limit?: number; // default 30, max 200
  /** Epoch ms: only messages before this instant (backward pagination). */
  before?: number;
  /** `nextCursor` of the previous page: composite cut (timestamp, seq), without skipping or repeating ties. */
  cursor?: string;
  after?: number;
  fromMe?: boolean;
  kind?: string;
}

export interface SearchMessagesInput {
  query: string;
  chat?: string;
  limit?: number;
}

export interface NewMessagesInput {
  /** `seq` of the last message already seen. Omitted = only the current cursor (no items). */
  sinceSeq?: number;
  chat?: string;
  includeFromMe?: boolean;
  limit?: number;
}

export interface NewMessagesResult {
  items: Message[];
  /** Use as `sinceSeq` in the next call. */
  cursor: number;
  /** Present when the own chat was left out because the assistant is the one who routes it. */
  notice?: string;
}

export interface WaitForMessagesInput extends NewMessagesInput {
  /** Max 55000. */
  timeoutMs?: number;
}

export interface SendResult {
  /** `dry_run` = validated and audited, not sent. */
  outcome: "sent" | "dry_run";
  messageId: string | null;
  chatJid: string;
  timestamp: number;
}

export interface SendTextInput {
  chat: string;
  text: string;
  replyToMessageId?: string;
  mentions?: string[]; // JIDs
}

export type MediaKind = "image" | "video" | "audio" | "voice" | "document" | "sticker";

export interface SendMediaInput {
  chat: string;
  kind: MediaKind;
  /** Local path inside `policy.mediaRoots`. URLs are not accepted (SSRF). */
  path: string;
  caption?: string;
  fileName?: string;
  replyToMessageId?: string;
}

export interface SendLocationInput {
  chat: string;
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export interface SendContactInput {
  chat: string;
  contacts: { displayName: string; phone: string }[];
}

export interface SendPollInput {
  chat: string;
  question: string;
  options: string[]; // 2..12
  multipleAnswers?: boolean;
}

export interface MessageTarget {
  chat: string;
  messageId: string;
}

export interface DownloadMediaResult {
  path: string;
  mimetype: string | null;
  sizeBytes: number;
}

export interface GroupCreateInput {
  subject: string;
  participants: string[]; // phones or JIDs
}

export type GroupParticipantAction = "add" | "remove" | "promote" | "demote";

export type DraftInput =
  | { type: "text"; input: SendTextInput }
  | { type: "media"; input: SendMediaInput }
  | { type: "location"; input: SendLocationInput }
  | { type: "contact"; input: SendContactInput }
  | { type: "poll"; input: SendPollInput };

export interface WaApi {
  // --- connection -------------------------------------------------------------
  status(): Promise<ConnectionStatus>;
  /** Starts/resumes login. With `phone`, returns a pairing code instead of a QR. */
  login(input?: { phone?: string }): Promise<LoginResult>;
  /**
   * Ends the WhatsApp session (unlinks the device). Destructive and owner-only: denied to the `mcp` actor.
   * Always deletes the engine's originals (`raw_messages`); `purgeData` also deletes local chats and messages.
   */
  logout(input?: { purgeData?: boolean }): Promise<{ ok: true }>;

  // --- reading -------------------------------------------------------------
  listChats(input?: ListChatsInput): Promise<Page<Chat>>;
  getChat(chat: string): Promise<Chat>;
  listMessages(input: ListMessagesInput): Promise<Page<Message>>;
  /** A message plus its neighbours (before/after) for context. */
  getMessageContext(input: MessageTarget & { before?: number; after?: number }): Promise<Message[]>;
  searchMessages(input: SearchMessagesInput): Promise<Message[]>;
  searchContacts(input: { query: string; limit?: number }): Promise<Contact[]>;
  getContact(chat: string): Promise<Contact>;
  listGroups(input?: { query?: string; limit?: number }): Promise<GroupInfo[]>;
  getGroupInfo(chat: string): Promise<GroupInfo>;
  getNewMessages(input?: NewMessagesInput): Promise<NewMessagesResult>;
  /** Long-poll: returns as soon as there is a new message or when the timeout expires. */
  waitForMessages(input: WaitForMessagesInput): Promise<NewMessagesResult>;
  downloadMedia(input: MessageTarget): Promise<DownloadMediaResult>;
  /** Asks WhatsApp which phone numbers have an account. */
  checkNumbers(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]>;

  // --- low-risk actions (mode >= interact) -----------------------------
  markRead(input: { chat: string; messageIds?: string[] }): Promise<{ ok: true }>;
  react(input: MessageTarget & { emoji: string }): Promise<{ ok: true }>; // emoji "" removes
  star(input: MessageTarget & { starred: boolean }): Promise<{ ok: true }>;
  pinChat(input: { chat: string; pinned: boolean }): Promise<{ ok: true }>;
  muteChat(input: { chat: string; durationMs: number | null }): Promise<{ ok: true }>; // null = unmute
  archiveChat(input: { chat: string; archived: boolean }): Promise<{ ok: true }>;
  setTyping(input: { chat: string; state: "composing" | "recording" | "paused" }): Promise<{ ok: true }>;

  // --- sending (visible to third parties; mode=send, or through a draft in mode=draft) --
  sendText(input: SendTextInput): Promise<SendResult>;
  sendMedia(input: SendMediaInput): Promise<SendResult>;
  sendLocation(input: SendLocationInput): Promise<SendResult>;
  sendContact(input: SendContactInput): Promise<SendResult>;
  sendPoll(input: SendPollInput): Promise<SendResult>;
  forwardMessage(input: MessageTarget & { toChat: string }): Promise<SendResult>;
  editMessage(input: MessageTarget & { text: string }): Promise<{ ok: true }>;
  /** `forEveryone=false` deletes only for you. */
  deleteMessage(input: MessageTarget & { forEveryone: boolean }): Promise<{ ok: true }>;

  // --- drafts (safe flow for agents) -------------------------------
  createDraft(input: DraftInput): Promise<Draft>;
  listDrafts(): Promise<Draft[]>;
  confirmDraft(input: { draftId: string }): Promise<SendResult>;
  discardDraft(input: { draftId: string }): Promise<{ ok: true }>;

  // --- groups (admin) ------------------------------------------------------
  createGroup(input: GroupCreateInput): Promise<GroupInfo>;
  updateGroupParticipants(input: {
    chat: string;
    participants: string[];
    action: GroupParticipantAction;
  }): Promise<{ ok: true }>;
  updateGroup(input: { chat: string; subject?: string; description?: string }): Promise<{ ok: true }>;
  leaveGroup(input: { chat: string }): Promise<{ ok: true }>;
  getGroupInviteLink(input: { chat: string }): Promise<{ url: string }>;

  // --- local aliases -----------------------------------------------------
  /**
   * Gives a local alias to a chat/contact (the phone's contacts app never reaches the linked device).
   * OWNER ONLY: denied to the `mcp` actor (a hijacked agent could redirect a name).
   * `chat` is resolved without aliases and must be a user (or an explicit group JID).
   */
  setAlias(input: { alias: string; chat: string }): Promise<Alias>;
  /** Removes an alias. OWNER ONLY: denied to the `mcp` actor. */
  removeAlias(input: { alias: string }): Promise<{ ok: true }>;
  listAliases(): Promise<Alias[]>;

  // --- administration -------------------------------------------------------
  getPolicy(): Promise<PolicyConfig>;
  listAudit(input?: { limit?: number }): Promise<AuditEntry[]>;
}

/** Names of the `WaApi` methods, used by the RPC transport (daemon <-> client). */
export const WA_API_METHODS = [
  "status",
  "login",
  "logout",
  "listChats",
  "getChat",
  "listMessages",
  "getMessageContext",
  "searchMessages",
  "searchContacts",
  "getContact",
  "listGroups",
  "getGroupInfo",
  "getNewMessages",
  "waitForMessages",
  "downloadMedia",
  "checkNumbers",
  "markRead",
  "react",
  "star",
  "pinChat",
  "muteChat",
  "archiveChat",
  "setTyping",
  "sendText",
  "sendMedia",
  "sendLocation",
  "sendContact",
  "sendPoll",
  "forwardMessage",
  "editMessage",
  "deleteMessage",
  "createDraft",
  "listDrafts",
  "confirmDraft",
  "discardDraft",
  "createGroup",
  "updateGroupParticipants",
  "updateGroup",
  "leaveGroup",
  "getGroupInviteLink",
  "setAlias",
  "removeAlias",
  "listAliases",
  "getPolicy",
  "listAudit",
] as const satisfies readonly (keyof WaApi)[];

export type WaApiMethod = (typeof WA_API_METHODS)[number];
