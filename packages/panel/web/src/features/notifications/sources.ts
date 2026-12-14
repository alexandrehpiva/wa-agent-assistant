import { ChatEventType, ChatRole, type ChatSseData } from "@wa-agent/contracts";
import type { PanelEvent } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { type AppNotification, excerptOf } from "./notification-model.js";

export type Candidate = Omit<AppNotification, "read">;

/**
 * What a `chat` event of the live stream says to the owner, or `null` when it is not for the bell. Only what the
 * assistant wrote counts (an answer, a file, a request for a yes or a code): what the owner sent himself, the progress
 * of a turn and the quiet lines never do. The id is per source, so a frame that comes again (the stream resumed) is
 * the same notification.
 */
export function candidateOfChatEvent(data: ChatSseData): Candidate | null {
  switch (data.type) {
    case ChatEventType.AssistantMessage: {
      const { message } = data;
      if (message.role !== ChatRole.Assistant) return null;
      const text = excerptOf(message.text);
      const file = message.attachments[0];
      if (text === "" && !file) return null;
      return {
        id: `msg:${message.id}`,
        kind: text === "" ? "file" : "message",
        title: text === "" ? t.notifications.kinds.file : t.notifications.kinds.message,
        body: text === "" ? `${t.notifications.fileBody}${file ? ` ${file.name}` : ""}` : text,
        at: message.at,
        target: { kind: "chat", messageId: message.id },
      };
    }
    case ChatEventType.ApprovalRequested:
      return {
        id: `approval:${data.approvalId}`,
        kind: "approval",
        title: t.notifications.kinds.approval,
        body: excerptOf(data.summary) || t.notifications.approvalFallback,
        at: data.at,
        target: { kind: "chat", messageId: data.messageId },
      };
    case ChatEventType.GateRequested:
      return {
        id: `gate:${data.gateId}`,
        kind: "gate",
        title: t.notifications.kinds.gate,
        body: t.notifications.gateBody,
        at: data.at,
        target: { kind: "chat", messageId: null },
      };
    default:
      return null;
  }
}

/** The ids a request for a yes or a code answered by someone else stops waiting on. */
export function settledIdOf(data: ChatSseData): string | null {
  if (data.type === ChatEventType.ApprovalResolved) return `approval:${data.approvalId}`;
  if (data.type === ChatEventType.GateResolved) return `gate:${data.gateId}`;
  return null;
}

/** A pending item that is open and was not written by the owner's own panel message. */
export function candidateOfPending(event: PanelEvent, now: number): Candidate | null {
  if (event.pending?.status !== "open") return null;
  if (event.source.type === "panel") return null;
  return {
    id: `pending:${event.id}`,
    kind: "pending",
    title: t.notifications.kinds.pending,
    body: excerptOf(event.pending.title),
    at: Math.min(event.pending.openedAt, now),
    target: { kind: "pending", eventId: event.id, subjectId: event.subjectId },
  };
}
