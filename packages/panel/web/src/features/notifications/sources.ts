import { ChatCardKind, ChatEventType, ChatRole, type ChatSseData } from "@wa-agent/contracts";
import type { PanelEvent, PanelNotification } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { type AppNotification, excerptOf, type NotificationPlace } from "./notification-model.js";

export type Candidate = Omit<AppNotification, "read">;

/** Every notification leads to its own detail page; what it is about (a message, a pending item) is one tap further. */
function candidate(
  id: string,
  fields: Omit<Candidate, "id" | "target" | "about">,
  about?: NotificationPlace,
): Candidate {
  return {
    id,
    ...fields,
    target: { kind: "notification", notificationId: id },
    ...(about === undefined ? {} : { about }),
  };
}

/**
 * What a `chat` event of the live stream says to the owner, or `null` when it is not for the bell. A request for a yes
 * or a code always counts: it waits for him. What the assistant wrote (an answer or a file) counts only when the
 * assistant itself marked it as needing his special attention (`message.attention`, set by its own tool): the words of
 * the text are never read, so an ordinary answer, a progress line or a session's report stays in the chat. What the
 * owner sent himself, the progress of a turn and the quiet lines never count. The id is per source, so a frame that
 * comes again (the stream resumed) is the same notification.
 */
export function candidateOfChatEvent(data: ChatSseData): Candidate | null {
  switch (data.type) {
    case ChatEventType.AssistantMessage: {
      const { message } = data;
      if (message.role !== ChatRole.Assistant) return null;
      if (message.attention === undefined) return null;
      const isFile =
        excerptOf(message.text) === "" &&
        (message.attachments.length > 0 || message.cards.some((card) => card.kind === ChatCardKind.File));
      return candidate(
        `msg:${message.id}`,
        {
          kind: isFile ? "file" : "message",
          title: isFile ? t.notifications.kinds.file : t.notifications.kinds.message,
          body: excerptOf(message.attention.reason),
          at: message.at,
        },
        { kind: "chat", messageId: message.id },
      );
    }
    case ChatEventType.ApprovalRequested:
      return candidate(
        `approval:${data.approvalId}`,
        {
          kind: "approval",
          title: t.notifications.kinds.approval,
          body: excerptOf(data.summary) || t.notifications.approvalFallback,
          at: data.at,
          urgent: { expiresAt: data.expiresAt, settled: false },
        },
        { kind: "chat", messageId: data.messageId },
      );
    case ChatEventType.GateRequested:
      return candidate(
        `gate:${data.gateId}`,
        {
          kind: "gate",
          title: t.notifications.kinds.gate,
          body: t.notifications.gateBody,
          at: data.at,
          urgent: { expiresAt: data.expiresAt, settled: false },
        },
        { kind: "chat", messageId: null },
      );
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

/**
 * A pending item that is open, was not written by the owner's own panel message and that the assistant (or a session
 * through it) marked as needing his special attention. An item without the mark only waits on the panel.
 */
export function candidateOfPending(event: PanelEvent, now: number): Candidate | null {
  if (event.pending?.status !== "open") return null;
  if (event.source.type === "panel") return null;
  if (event.pending.attention === undefined) return null;
  return candidate(
    `pending:${event.id}`,
    {
      kind: "pending",
      title: t.notifications.kinds.pending,
      body: excerptOf(`${event.pending.attention.reason}: ${event.pending.title}`),
      at: Math.min(event.pending.openedAt, now),
    },
    { kind: "pending", eventId: event.id, subjectId: event.subjectId },
  );
}

/**
 * A direct notification of the assistant: it exists to notify, so it always counts. The title is the one the assistant
 * gave or the default one; the id is the stored one, so every device and tab, also one that opens later, lists it once.
 * Tapping it opens its detail page, with the message it points at one tap away.
 */
export function candidateOfNotification(notification: PanelNotification): Candidate {
  const { request } = notification;
  if (request !== undefined) {
    return candidate(notification.id, {
      kind: "request",
      title: t.notifications.request[request.kind],
      body: excerptOf(notification.text),
      at: notification.at,
      urgent: { expiresAt: request.expiresAt, settled: request.state !== "open", kind: request.kind },
    });
  }
  return candidate(
    `notify:${notification.id}`,
    {
      kind: "message",
      title: notification.title ?? t.notifications.kinds.message,
      body: excerptOf(notification.text),
      at: notification.at,
    },
    { kind: "chat", messageId: notification.messageId },
  );
}
