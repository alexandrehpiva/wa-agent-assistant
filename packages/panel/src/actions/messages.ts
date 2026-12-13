import type { MessageView } from "../contracts/api.js";
import type { ActionContext } from "./context.js";
import { ActionError, notFound } from "./errors.js";

function unavailable(): ActionError {
  return new ActionError("daemon_unavailable", "The assistant is not reachable right now.");
}

/**
 * The message an event points at, with neighbours, fetched from the assistant on demand (bodies are never
 * stored). Needs the daemon: when it is down, fails with `daemon_unavailable` and nothing else is affected.
 */
export async function messageOf(
  context: ActionContext,
  eventId: string,
  before: number,
  after: number,
): Promise<MessageView[]> {
  const event = await context.repos.events.get(eventId);
  if (event === null) throw notFound("event", eventId);
  if (event.source.type !== "whatsapp")
    throw new ActionError("invalid_input", "This event has no stored message.");
  const messageId = event.source.messageId;

  try {
    const status = await context.daemon.status();
    if (!status.reachable || status.selfChat === null) throw unavailable();
    const messages = await context.daemon.messageContext({
      selfChat: status.selfChat,
      messageId,
      before,
      after,
    });
    return messages
      .map((message) => ({
        messageId: message.messageId,
        at: message.at,
        kind: message.kind,
        text: message.text,
        focus: message.messageId === messageId,
      }))
      .sort((a, b) => a.at - b.at);
  } catch (error) {
    throw error instanceof ActionError ? error : unavailable();
  }
}
