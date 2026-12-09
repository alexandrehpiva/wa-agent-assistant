import type { Chat, Contact, Draft, GroupInfo, Message } from "../../src/core/types.js";

export const ME = "5511900000000@s.whatsapp.net";
export const ANA = "5511999990001@s.whatsapp.net";
export const BRUNO = "5511999990002@s.whatsapp.net";
export const GROUP = "120363000000000001@g.us";

export function msg(overrides: Partial<Omit<Message, "seq">> & { id: string }): Omit<Message, "seq"> {
  return {
    chatJid: ANA,
    senderJid: ANA,
    senderName: null,
    fromMe: false,
    timestamp: 1_000,
    kind: "text",
    text: "hello",
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...overrides,
  };
}

export function contact(overrides: Partial<Contact> & { jid: string }): Contact {
  return { phone: null, name: null, pushName: null, isBusiness: false, ...overrides };
}

export function group(overrides: Partial<GroupInfo> & { jid: string }): GroupInfo {
  return {
    subject: "Group",
    description: null,
    ownerJid: null,
    createdAt: null,
    announce: false,
    restrict: false,
    participants: [],
    ...overrides,
  };
}

export function draft(overrides: Partial<Draft> & { id: string }): Draft {
  return {
    chatJid: ANA,
    kind: "text",
    preview: "preview",
    payload: { chat: ANA, text: "hi" },
    createdAt: 1_000,
    expiresAt: 2_000,
    status: "pending",
    ...overrides,
  };
}

export type ChatInput = Partial<Chat> & { jid: string };
