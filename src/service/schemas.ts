/**
 * Zod (v4) input schemas for ALL `WaApi` methods.
 * Used at the daemon boundary (validation) and by the MCP (tool inputSchema).
 * Descriptions are written in English for AI agents.
 */
import { z } from "zod";
import type { WaApiMethod } from "../core/api.js";
import type { MessageKind } from "../core/types.js";
import { WaError } from "../core/types.js";

const MESSAGE_KINDS = [
  "text",
  "image",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
  "location",
  "contact",
  "poll",
  "reaction",
  "system",
  "other",
] as const satisfies readonly MessageKind[];

const MEDIA_KINDS = ["image", "video", "audio", "voice", "document", "sticker"] as const;

const MAX_TEXT = 65536;
const MAX_MUTE_MS = 366 * 24 * 60 * 60 * 1000;

const phoneText = z
  .string()
  .max(40)
  .refine((value) => {
    const digits = value.replace(/\D/g, "");
    return digits.length >= 8 && digits.length <= 15 && /^\+?[\d\s().-]+$/.test(value.trim());
  }, "must be a phone number with country code, 8 to 15 digits (e.g. +55 11 99999-9999)");

const chat = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "Target chat. Accepts a full JID (5511999999999@s.whatsapp.net, 120363000000000000@g.us), a phone number with country code (+55 11 99999-9999), or a contact/group name. A name matching several chats fails with AMBIGUOUS_CHAT and lists candidates: retry with the JID.",
  );
const messageId = z
  .string()
  .min(1)
  .max(200)
  .describe("WhatsApp message id (the `id` field of a message returned by the read tools).");
const limit = (max: number, what: string) =>
  z.number().int().min(1).max(max).optional().describe(`Maximum number of ${what} to return (1-${max}).`);

const emptyInput = z.strictObject({});

export const statusInput = emptyInput;
export const logoutInput = z.strictObject({
  purgeData: z
    .boolean()
    .optional()
    .describe("Also erase local chats, contacts, groups and messages (the audit log is kept)."),
});
export const listDraftsInput = emptyInput;
export const getPolicyInput = emptyInput;

export const loginInput = z.strictObject({
  phone: phoneText
    .optional()
    .describe(
      "Optional phone number of the account to link. When given, an 8-character pairing code is returned instead of relying on the QR code.",
    ),
});

export const listChatsInput = z.strictObject({
  limit: limit(200, "chats"),
  cursor: z.string().max(500).optional().describe("Opaque `nextCursor` of the previous page."),
  unreadOnly: z.boolean().optional().describe("Only chats with unread messages."),
  kind: z
    .enum(["user", "group", "all"])
    .optional()
    .describe("Restrict to direct chats or groups (default all)."),
  query: z.string().max(200).optional().describe("Filter chats by name (substring, case-insensitive)."),
});

export const getChatInput = z.strictObject({ chat });

export const listMessagesInput = z.strictObject({
  chat,
  limit: limit(200, "messages"),
  before: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Epoch ms. Only messages older than this instant. Use the previous page `nextCursor` to go back.",
    ),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("Opaque `nextCursor` of the previous page. Prefer it over `before`: it never skips messages."),
  after: z.number().int().min(0).optional().describe("Epoch ms. Only messages newer than this instant."),
  fromMe: z
    .boolean()
    .optional()
    .describe("true = only messages sent by the account; false = only received ones."),
  kind: z.enum(MESSAGE_KINDS).optional().describe("Only messages of this kind."),
});

export const getMessageContextInput = z.strictObject({
  chat,
  messageId,
  before: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe("How many messages before the target (default 5)."),
  after: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe("How many messages after the target (default 5)."),
});

export const searchMessagesInput = z.strictObject({
  query: z.string().min(1).max(200).describe("Full-text query (plain words)."),
  chat: chat.optional().describe("Restrict the search to one chat (same formats as `chat`)."),
  limit: limit(100, "matches"),
});

export const searchContactsInput = z.strictObject({
  query: z.string().min(1).max(200).describe("Name or phone fragment."),
  limit: limit(100, "contacts"),
});

export const getContactInput = z.strictObject({ chat });

export const listGroupsInput = z.strictObject({
  query: z.string().max(200).optional().describe("Filter groups by subject."),
  limit: limit(200, "groups"),
});

export const getGroupInfoInput = z.strictObject({ chat });

const newMessagesFields = {
  sinceSeq: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "`seq` of the last message already seen (the `cursor` of the previous call). Omit it to get only the current cursor (no items); history sync batches are never returned as new.",
    ),
  chat: chat.optional().describe("Only messages of this chat."),
  includeFromMe: z.boolean().optional().describe("Include messages sent by the account (default false)."),
  limit: limit(200, "messages"),
};

export const getNewMessagesInput = z.strictObject(newMessagesFields);
export const waitForMessagesInput = z.strictObject({
  ...newMessagesFields,
  timeoutMs: z
    .number()
    .int()
    .min(0)
    .max(55000)
    .optional()
    .describe("How long to wait for a new message, in ms (max 55000, default 30000)."),
});

export const downloadMediaInput = z.strictObject({ chat, messageId });

export const checkNumbersInput = z.strictObject({
  phones: z.array(phoneText).min(1).max(50).describe("Phone numbers with country code (1-50)."),
});

export const markReadInput = z.strictObject({
  chat,
  messageIds: z
    .array(messageId)
    .min(1)
    .max(100)
    .optional()
    .describe("Specific messages to mark as read. Omit to mark the latest incoming messages of the chat."),
});

export const reactInput = z.strictObject({
  chat,
  messageId,
  emoji: z.string().max(16).describe('A single emoji, or "" (empty string) to remove your reaction.'),
});

export const starInput = z.strictObject({
  chat,
  messageId,
  starred: z.boolean().describe("true to star, false to unstar."),
});

export const pinChatInput = z.strictObject({
  chat,
  pinned: z.boolean().describe("true to pin, false to unpin."),
});

export const muteChatInput = z.strictObject({
  chat,
  durationMs: z
    .number()
    .int()
    .positive()
    .max(MAX_MUTE_MS)
    .nullable()
    .describe("Mute duration in ms (max one year), or null to unmute."),
});

export const archiveChatInput = z.strictObject({
  chat,
  archived: z.boolean().describe("true to archive, false to unarchive."),
});

export const setTypingInput = z.strictObject({
  chat,
  state: z.enum(["composing", "recording", "paused"]).describe("Presence to show to the other side."),
});

const replyTo = z.string().min(1).max(200).optional().describe("Id of a message of the same chat to quote.");

export const sendTextInput = z.strictObject({
  chat,
  text: z.string().min(1).max(MAX_TEXT).describe("Message text (1-65536 chars)."),
  replyToMessageId: replyTo,
  mentions: z.array(z.string().min(3).max(100)).max(50).optional().describe("JIDs of mentioned users."),
});

export const sendMediaInput = z.strictObject({
  chat,
  kind: z
    .enum(MEDIA_KINDS)
    .describe("How to send the file: image, video, audio, voice (push-to-talk), document or sticker."),
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      "Absolute local path of the file. It must be inside one of the configured media roots. URLs are rejected.",
    ),
  caption: z.string().max(2048).optional().describe("Caption (image, video, document)."),
  fileName: z.string().min(1).max(255).optional().describe("File name shown to the recipient (documents)."),
  replyToMessageId: replyTo,
});

export const sendLocationInput = z.strictObject({
  chat,
  latitude: z.number().min(-90).max(90).describe("Latitude in decimal degrees."),
  longitude: z.number().min(-180).max(180).describe("Longitude in decimal degrees."),
  name: z.string().max(100).optional().describe("Place name."),
  address: z.string().max(300).optional().describe("Place address."),
});

export const sendContactInput = z.strictObject({
  chat,
  contacts: z
    .array(
      z.strictObject({
        displayName: z.string().min(1).max(100).describe("Name shown on the contact card."),
        phone: phoneText.describe("Phone number with country code."),
      }),
    )
    .min(1)
    .max(10)
    .describe("Contact cards to send (1-10)."),
});

export const sendPollInput = z.strictObject({
  chat,
  question: z.string().min(1).max(255).describe("Poll question."),
  options: z.array(z.string().min(1).max(100)).min(2).max(12).describe("Poll options (2-12, unique)."),
  multipleAnswers: z.boolean().optional().describe("Allow selecting more than one option (default false)."),
});

export const forwardMessageInput = z.strictObject({
  chat: chat.describe("Chat that contains the message to forward (same formats as `chat`)."),
  messageId,
  toChat: chat.describe("Destination chat (same formats as `chat`)."),
});

export const editMessageInput = z.strictObject({
  chat,
  messageId: messageId.describe("Id of one of YOUR OWN messages."),
  text: z.string().min(1).max(MAX_TEXT).describe("New text."),
});

export const deleteMessageInput = z.strictObject({
  chat,
  messageId,
  forEveryone: z.boolean().describe("true = delete for everyone (visible to others); false = only for you."),
});

export const createDraftInput = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("text"), input: sendTextInput }),
    z.strictObject({ type: z.literal("media"), input: sendMediaInput }),
    z.strictObject({ type: z.literal("location"), input: sendLocationInput }),
    z.strictObject({ type: z.literal("contact"), input: sendContactInput }),
    z.strictObject({ type: z.literal("poll"), input: sendPollInput }),
  ])
  .describe(
    "A draft of an outgoing message: `type` selects the kind and `input` has the same fields as the matching send tool. Nothing is sent until a human confirms the draft.",
  );

const draftId = z.string().min(1).max(100).describe("Draft id returned by createDraft/listDrafts.");
export const confirmDraftInput = z.strictObject({ draftId });
export const discardDraftInput = z.strictObject({ draftId });

export const createGroupInput = z.strictObject({
  subject: z.string().min(1).max(100).describe("Group name (1-100 chars)."),
  participants: z
    .array(z.string().min(3).max(100))
    .min(1)
    .max(256)
    .describe("Phone numbers (with country code) or user JIDs of the initial participants."),
});

export const updateGroupParticipantsInput = z.strictObject({
  chat,
  participants: z.array(z.string().min(3).max(100)).min(1).max(50).describe("Phone numbers or user JIDs."),
  action: z.enum(["add", "remove", "promote", "demote"]).describe("What to do with the participants."),
});

export const updateGroupInput = z
  .strictObject({
    chat,
    subject: z.string().min(1).max(100).optional().describe("New group name."),
    description: z.string().max(2048).optional().describe("New group description."),
  })
  .refine((value) => value.subject !== undefined || value.description !== undefined, {
    message: "provide at least one of `subject` or `description`",
  });

export const leaveGroupInput = z.strictObject({ chat });
export const getGroupInviteLinkInput = z.strictObject({ chat });

export const setAliasInput = z.strictObject({
  alias: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe(
      'Local nickname, case- and accent-insensitive and unique (e.g. "Beto"). Must not be a phone number or a JID.',
    ),
  chat: chat.describe(
    "Chat or contact the alias points to: JID, phone number with country code, or an existing contact/chat name (other aliases are NOT accepted). A group is accepted only by its explicit group JID.",
  ),
});
export const removeAliasInput = z.strictObject({
  alias: z.string().trim().min(1).max(60).describe("The alias to remove (case- and accent-insensitive)."),
});
export const listAliasesInput = emptyInput;

export const listAuditInput = z.strictObject({
  limit: limit(500, "audit entries"),
});

/** One schema per `WaApi` method; the `Record` type makes the compiler flag a method without a schema. */
export const inputSchemas: Record<WaApiMethod, z.ZodType> = {
  status: statusInput,
  login: loginInput,
  logout: logoutInput,
  listChats: listChatsInput,
  getChat: getChatInput,
  listMessages: listMessagesInput,
  getMessageContext: getMessageContextInput,
  searchMessages: searchMessagesInput,
  searchContacts: searchContactsInput,
  getContact: getContactInput,
  listGroups: listGroupsInput,
  getGroupInfo: getGroupInfoInput,
  getNewMessages: getNewMessagesInput,
  waitForMessages: waitForMessagesInput,
  downloadMedia: downloadMediaInput,
  checkNumbers: checkNumbersInput,
  markRead: markReadInput,
  react: reactInput,
  star: starInput,
  pinChat: pinChatInput,
  muteChat: muteChatInput,
  archiveChat: archiveChatInput,
  setTyping: setTypingInput,
  sendText: sendTextInput,
  sendMedia: sendMediaInput,
  sendLocation: sendLocationInput,
  sendContact: sendContactInput,
  sendPoll: sendPollInput,
  forwardMessage: forwardMessageInput,
  editMessage: editMessageInput,
  deleteMessage: deleteMessageInput,
  createDraft: createDraftInput,
  listDrafts: listDraftsInput,
  confirmDraft: confirmDraftInput,
  discardDraft: discardDraftInput,
  createGroup: createGroupInput,
  updateGroupParticipants: updateGroupParticipantsInput,
  updateGroup: updateGroupInput,
  leaveGroup: leaveGroupInput,
  getGroupInviteLink: getGroupInviteLinkInput,
  setAlias: setAliasInput,
  removeAlias: removeAliasInput,
  listAliases: listAliasesInput,
  getPolicy: getPolicyInput,
  listAudit: listAuditInput,
};

/** Summarizes the fields a schema expects, to help the agent fix the call. */
function describeExpectedFields(schema: z.ZodType): string {
  try {
    const json = z.toJSONSchema(schema, { unrepresentable: "any" }) as {
      properties?: Record<string, { type?: string | string[]; enum?: unknown[] }>;
      required?: string[];
    };
    const required = new Set(json.required ?? []);
    const fields = Object.entries(json.properties ?? {}).map(([name, prop]) => {
      const type = prop.enum
        ? prop.enum.map((v) => JSON.stringify(v)).join("|")
        : [prop.type].flat().join("|");
      return `${name} (${type || "any"}${required.has(name) ? ", required" : ", optional"})`;
    });
    return fields.length > 0 ? `Expected fields: ${fields.join(", ")}.` : "This method takes no input.";
  } catch {
    return "";
  }
}

/** Validates a method's input; an error becomes `INVALID_INPUT` with a message the LLM can use to fix the call. */
export function parseInput(method: WaApiMethod, input: unknown): unknown {
  return parseWithSchema(method, inputSchemas[method], input);
}

/** Same as `parseInput`, for any schema (routes of the assistant modules). */
export function parseWithSchema(method: string, schema: z.ZodType, input: unknown): unknown {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(input)";
    return `${where}: ${issue.message}`;
  });
  const message =
    `Invalid input for ${method}. ${problems.join("; ")}. ${describeExpectedFields(schema)}`.trim();
  throw new WaError("INVALID_INPUT", message, { method, issues: problems });
}
