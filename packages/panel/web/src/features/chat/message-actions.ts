import { ChatCardKind, type ChatMessage, ChatRole, type FileRef } from "@wa-agent/contracts";

/** What the owner can do with one message, in the order the menu lists them. */
export const MessageAction = {
  Reply: "reply",
  CopyText: "copyText",
  CopyMarkdown: "copyMarkdown",
  Download: "download",
  Pin: "pin",
  Unpin: "unpin",
  Flags: "flags",
  ViewSubject: "viewSubject",
} as const;
export type MessageAction = (typeof MessageAction)[keyof typeof MessageAction];

/** The files of a message: the ones sent with it and the ones its file cards carry, each once. */
export function filesOf(message: ChatMessage): FileRef[] {
  const files = [...message.attachments];
  for (const card of message.cards) {
    if (card.kind === ChatCardKind.File && !files.some((file) => file.id === card.file.id))
      files.push(card.file);
  }
  return files;
}

/** Whether the message asks something of the owner (an approval or a code request): it takes no reply. */
export function isRequest(message: ChatMessage): boolean {
  return message.cards.some((card) => card.kind === ChatCardKind.Approval || card.kind === ChatCardKind.Gate);
}

/**
 * The actions that apply to a message. Every message can be replied to except the cards that ask for a decision; the
 * copy actions need text; "Baixar anexo" needs a file; "Ver no assunto" needs the message to belong to a subject.
 */
export function actionsFor(message: ChatMessage): MessageAction[] {
  if (message.role === ChatRole.System) return [];
  const actions: MessageAction[] = [];
  if (!isRequest(message)) actions.push(MessageAction.Reply);
  if (message.text !== "") actions.push(MessageAction.CopyText, MessageAction.CopyMarkdown);
  if (filesOf(message).some((file) => file.available)) actions.push(MessageAction.Download);
  actions.push(message.pinnedAt === null ? MessageAction.Pin : MessageAction.Unpin);
  actions.push(MessageAction.Flags);
  if (message.subjectId !== null) actions.push(MessageAction.ViewSubject);
  return actions;
}

/** What the quote bar and the bubble show about a quoted message. */
export interface Quote {
  id: string;
  role: "owner" | "assistant";
  excerpt: string;
}

/** How many messages one message can quote (the same limit as the assistant's contract). */
export const QUOTES_MAX = 20;

/** How much of the message is quoted: the stored excerpt of the server is cut at the same size. */
export const QUOTE_EXCERPT_CHARS = 300;

/** The quote of a message: its text on one line, or the name of its first file when it has no text. */
export function quoteOf(message: ChatMessage): Quote | null {
  if (message.role === ChatRole.System) return null;
  const flat = message.text.replace(/\s+/g, " ").trim();
  const source = flat === "" ? (filesOf(message)[0]?.name ?? "") : flat;
  return {
    id: message.id,
    role: message.role === ChatRole.Owner ? "owner" : "assistant",
    excerpt: source.length <= QUOTE_EXCERPT_CHARS ? source : `${source.slice(0, QUOTE_EXCERPT_CHARS)}…`,
  };
}
