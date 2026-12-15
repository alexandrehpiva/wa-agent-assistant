import type { ChatEvent, ChatMessage, ChatSseData, ChatStateOutput } from "@wa-agent/contracts";
import type { ChatHistoryOutput } from "../../api/types.js";

/** Invented data for the tests of the chat: a message, the state, a page, and events with their envelope. */

const AT = 1_700_000_000_000;

export function message(overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "seq">): ChatMessage {
  return {
    role: "assistant",
    text: "",
    replyTo: null,
    replyTos: [],
    pinnedAt: null,
    flags: [],
    subjectId: null,
    clientId: null,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: AT + overrides.seq,
    ...overrides,
  };
}

export function ownerMessage(seq: number, text: string, clientId: string): ChatMessage {
  return message({ id: `m${seq}`, seq, role: "owner", text, clientId });
}

export function chatState(overrides: Partial<ChatStateOutput> = {}): ChatStateOutput {
  return {
    lastEventId: 0,
    status: "ready",
    queuePosition: null,
    turnId: null,
    pins: [],
    pendingApprovals: [],
    pendingGate: null,
    contextPercent: null,
    summary: null,
    resetAt: null,
    ...overrides,
  };
}

export function page(messages: ChatMessage[], overrides: Partial<ChatHistoryOutput> = {}): ChatHistoryOutput {
  return { messages, hasMoreBefore: false, hasMoreAfter: false, ...overrides };
}

/** What an event says, without its envelope; distributes over the union so each type keeps its own fields. */
type BodyOf<E = ChatEvent> = E extends ChatEvent ? Omit<E, "id" | "at" | "conversationId"> : never;

/** An event of the assistant with its envelope; the id is the one it would have in the journal. */
export function event(id: number, body: BodyOf): ChatSseData {
  return { ...body, id, at: AT + id, conversationId: "web" } as unknown as ChatSseData;
}

export const connection = (connected: boolean, reason: "unavailable" | "channel_disabled" | null = null) =>
  ({ type: "chat.connection", at: AT, connected, reason }) as ChatSseData;
