/**
 * What a push says. The words and the one-line excerpt are the ones of the bell in the page (`web/src/features/
 * notifications/sources.ts`), so a push and the bell never describe the same thing differently. The panel speaks
 * pt-BR (its own interface has no other language).
 */
import {
  type ChatEvent,
  ChatEventType,
  ChatRole,
  type PushPayload,
  type PushTarget,
  pushOpenUrl,
} from "@wa-agent/contracts";
import type { PanelEvent } from "../contracts/domain.js";

const EXCERPT_CHARS = 140;

const TEXT = {
  message: "Nova mensagem do assistente",
  file: "Arquivo do assistente",
  approval: "O assistente espera sua aprovação",
  gate: "O assistente pede seu código",
  pending: "Nova pendência",
  fileBody: "O assistente enviou um arquivo.",
  gateBody: "Abra o chat para responder.",
  approvalFallback: "Um pedido aguarda a sua decisão.",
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
}

function candidate(
  id: string,
  kind: PushPayload["kind"],
  title: string,
  body: string,
  target: PushTarget,
  at: number,
): PushCandidate {
  return {
    payload: { v: 1, id, kind, title, body, url: pushOpenUrl(target, id) },
    at,
    urgent: kind === "approval" || kind === "gate",
  };
}

/** The same sources as the bell: what the assistant wrote, a request for a yes, a request for a code. */
export function candidateOfChat(event: ChatEvent): PushCandidate | null {
  switch (event.type) {
    case ChatEventType.AssistantMessage: {
      const { message } = event;
      if (message.role !== ChatRole.Assistant) return null;
      const text = excerptOf(message.text);
      const file = message.attachments[0];
      if (text === "" && !file) return null;
      const target: PushTarget = { kind: "chat", messageId: message.id };
      return text === ""
        ? candidate(
            `msg:${message.id}`,
            "file",
            TEXT.file,
            `${TEXT.fileBody}${file ? ` ${file.name}` : ""}`,
            target,
            message.at,
          )
        : candidate(`msg:${message.id}`, "message", TEXT.message, text, target, message.at);
    }
    case ChatEventType.ApprovalRequested:
      return candidate(
        `approval:${event.approvalId}`,
        "approval",
        TEXT.approval,
        excerptOf(event.summary) || TEXT.approvalFallback,
        { kind: "chat", messageId: event.messageId },
        event.at,
      );
    case ChatEventType.GateRequested:
      return candidate(
        `gate:${event.gateId}`,
        "gate",
        TEXT.gate,
        TEXT.gateBody,
        { kind: "chat", messageId: null },
        event.at,
      );
    default:
      return null;
  }
}

/** An open pending item that the owner's own panel message did not write. */
export function candidateOfPending(event: PanelEvent, now: number): PushCandidate | null {
  if (event.pending?.status !== "open") return null;
  if (event.source.type === "panel") return null;
  return candidate(
    `pending:${event.id}`,
    "pending",
    TEXT.pending,
    excerptOf(event.pending.title),
    { kind: "pending", eventId: event.id, subjectId: event.subjectId },
    Math.min(event.pending.openedAt, now),
  );
}
