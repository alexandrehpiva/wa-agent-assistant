/**
 * What a push says. The words and the one-line excerpt are the ones of the bell in the page (`web/src/features/
 * notifications/sources.ts`), so a push and the bell never describe the same thing differently. The panel speaks
 * pt-BR (its own interface has no other language).
 */
import {
  ChatCardKind,
  type ChatEvent,
  ChatEventType,
  ChatRole,
  type PanelNotification,
  type PushPayload,
  type PushTarget,
  pushOpenUrl,
} from "@wa-agent/contracts";
import type { PanelEvent } from "../contracts/domain.js";

const EXCERPT_CHARS = 140;

const TEXT = {
  message: "O assistente pede sua atenção",
  file: "Arquivo que pede sua atenção",
  approval: "O assistente espera sua aprovação",
  gate: "O assistente pede seu código",
  pending: "Pendência que pede sua atenção",
  gateBody: "Abra o chat para responder.",
  approvalFallback: "Um pedido aguarda a sua decisão.",
  /** The title of an urgent request, by what it asks of the owner (the kinds of `OWNER_REQUEST_KINDS`). */
  request: {
    approval: "URGENTE: aprove ou negue uma ação",
    group_send: "URGENTE: confirme o envio em grupo",
    code: "URGENTE: o código do autenticador",
    question: "URGENTE: uma sessão espera sua resposta",
    card: "URGENTE: o assistente espera sua resposta",
  },
  requestSettled: "Pedido encerrado",
  requestSettledBody: "Não precisa mais responder.",
} as const;

/** One line of plain text: the markdown marks and the line breaks are dropped. */
export function excerptOf(text: string): string {
  const flat = text
    .replace(/[*_`#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= EXCERPT_CHARS ? flat : `${flat.slice(0, EXCERPT_CHARS)}…`;
}

/** A thing that waits for the owner, before it is decided whether it is worth a push. */
export interface PushCandidate {
  payload: PushPayload;
  /** When it happened (epoch ms): an old one (a replay after a gap) is not pushed. */
  at: number;
  /** A request for a yes or a code is urgent and short-lived; the rest waits longer and is not. */
  urgent: boolean;
  /** What stops a repeat of the same thing; the payload id when absent. A settled request has its own, so it is sent after the open one. */
  dedupeKey?: string;
  /** How long a push service keeps it for a device that is off, when the thing has a deadline of its own. */
  ttlSeconds?: number;
}

/** Seconds a push service may keep a request: until its deadline, never less than half a minute nor more than an hour. */
export function ttlUntil(expiresAt: number, now: number): number {
  return Math.min(3600, Math.max(30, Math.ceil((expiresAt - now) / 1000)));
}

function candidate(
  id: string,
  kind: PushPayload["kind"],
  title: string,
  body: string,
  target: PushTarget,
  at: number,
  expiresAt?: number,
): PushCandidate {
  const urgent = kind === "approval" || kind === "gate" || kind === "request";
  return {
    payload: {
      v: 1,
      id,
      kind,
      title,
      body,
      url: pushOpenUrl(target, id),
      ...(urgent ? { urgent: true } : {}),
      ...(urgent && expiresAt !== undefined ? { expiresAt } : {}),
    },
    at,
    urgent,
    ...(urgent && expiresAt !== undefined ? { ttlSeconds: ttlUntil(expiresAt, at) } : {}),
  };
}

/** The same notification (same tag), now quiet: the request ended, so the worker replaces the urgent one and closes it. */
function settledCandidate(
  id: string,
  kind: PushPayload["kind"],
  target: PushTarget,
  at: number,
): PushCandidate {
  return {
    payload: {
      v: 1,
      id,
      kind,
      title: TEXT.requestSettled,
      body: TEXT.requestSettledBody,
      url: pushOpenUrl(target, id),
      settled: true,
    },
    at,
    urgent: false,
    dedupeKey: `settled:${id}`,
    ttlSeconds: 120,
  };
}

/**
 * The same sources and the same rule as the bell: a request for a yes or a code always; an answer or a file of the
 * assistant only when the assistant marked it (`message.attention`), and then the reason it gave is the text. The
 * words of a message are never read.
 */
export function candidateOfChat(event: ChatEvent): PushCandidate | null {
  switch (event.type) {
    case ChatEventType.AssistantMessage: {
      const { message } = event;
      if (message.role !== ChatRole.Assistant) return null;
      if (message.attention === undefined) return null;
      const isFile =
        excerptOf(message.text) === "" &&
        (message.attachments.length > 0 || message.cards.some((card) => card.kind === ChatCardKind.File));
      return candidate(
        `msg:${message.id}`,
        isFile ? "file" : "message",
        isFile ? TEXT.file : TEXT.message,
        excerptOf(message.attention.reason),
        { kind: "chat", messageId: message.id },
        message.at,
      );
    }
    case ChatEventType.ApprovalRequested:
      return candidate(
        `approval:${event.approvalId}`,
        "approval",
        TEXT.approval,
        excerptOf(event.summary) || TEXT.approvalFallback,
        { kind: "chat", messageId: event.messageId },
        event.at,
        event.expiresAt,
      );
    case ChatEventType.GateRequested:
      return candidate(
        `gate:${event.gateId}`,
        "gate",
        TEXT.gate,
        TEXT.gateBody,
        { kind: "chat", messageId: null },
        event.at,
        event.expiresAt,
      );
    case ChatEventType.ApprovalResolved:
      return settledCandidate(
        `approval:${event.approvalId}`,
        "approval",
        { kind: "chat", messageId: null },
        event.at,
      );
    case ChatEventType.GateResolved:
      return settledCandidate(`gate:${event.gateId}`, "gate", { kind: "chat", messageId: null }, event.at);
    default:
      return null;
  }
}

/** An open pending item that the assistant marked as needing attention and that the owner's own panel message did not write. */
export function candidateOfPending(event: PanelEvent, now: number): PushCandidate | null {
  if (event.pending?.status !== "open") return null;
  if (event.source.type === "panel") return null;
  if (event.pending.attention === undefined) return null;
  return candidate(
    `pending:${event.id}`,
    "pending",
    TEXT.pending,
    excerptOf(`${event.pending.attention.reason}: ${event.pending.title}`),
    { kind: "pending", eventId: event.id, subjectId: event.subjectId },
    Math.min(event.pending.openedAt, now),
  );
}

/**
 * A direct notification of the assistant: always worth a push (the assistant sent it on purpose, to this end). The title
 * is the one the assistant gave or the default one, and tapping it opens the message it points at, or the chat.
 */
export function candidateOfNotification(notification: PanelNotification): PushCandidate {
  const { request } = notification;
  if (request !== undefined) {
    const target: PushTarget = { kind: "chat", messageId: null };
    const id = notification.id;
    if (request.state !== "open")
      return settledCandidate(id, "request", target, request.settledAt ?? notification.at);
    return {
      ...candidate(
        id,
        "request",
        TEXT.request[request.kind],
        excerptOf(notification.text),
        target,
        notification.at,
        request.expiresAt,
      ),
    };
  }
  return candidate(
    `notify:${notification.id}`,
    "message",
    notification.title ?? TEXT.message,
    excerptOf(notification.text),
    { kind: "chat", messageId: notification.messageId },
    notification.at,
  );
}
