/** Shapes of the daemon's answers (defined in `@wa-agent/contracts`) and the mapping to the panel's own types. */
import {
  accountUsageOutputSchema,
  assistantConfigCancelOutputSchema,
  assistantConfigConfirmOutputSchema,
  assistantConfigGetOutputSchema,
  assistantConfigProposeOutputSchema,
  BAD_RESPONSE_CODE,
  readOnlySettingSchema,
  type WireMessage,
  wireContextSchema,
  wireNewMessagesSchema,
  wirePageSchema,
  wireSimulateSchema,
  wireStatusSchema,
  wireTopicSchema,
  wireTopicsSchema,
} from "@wa-agent/contracts";
import { z } from "zod";
import type { SelfChatMessage } from "../contracts/domain.js";
import type { AssistantTopicHint } from "../contracts/ports.js";
import { DaemonRpcError } from "./errors.js";

export {
  accountUsageOutputSchema as accountUsageSchema,
  assistantConfigCancelOutputSchema as configCancelSchema,
  assistantConfigConfirmOutputSchema as configConfirmSchema,
  assistantConfigProposeOutputSchema as configProposeSchema,
  wireContextSchema as contextSchema,
  wireNewMessagesSchema as newMessagesSchema,
  wirePageSchema as pageSchema,
  wireSimulateSchema as simulateSchema,
  wireStatusSchema as statusSchema,
  wireTopicsSchema as topicsSchema,
};

/**
 * `assistantConfigGet` as the panel reads it: the contract's `{ version, values }` plus the read-only items of the
 * Settings screen. Until the contract carries `readOnly`, an answer without it reads as an empty list.
 */
export const configGetSchema = assistantConfigGetOutputSchema.extend({
  readOnly: z.array(readOnlySettingSchema).default([]),
});

export function toSelfChatMessage(wire: WireMessage): SelfChatMessage {
  return {
    messageId: wire.id,
    seq: wire.seq,
    at: wire.timestamp,
    kind: wire.kind,
    text: wire.text,
    quotedMessageId: wire.quotedMessageId,
    forwarded: wire.forwarded,
  };
}

/** Topics that do not have the expected shape are skipped; the list is only a hint. */
export function toTopicHints(raw: unknown[]): AssistantTopicHint[] {
  const hints: AssistantTopicHint[] = [];
  for (const entry of raw) {
    const topic = wireTopicSchema.safeParse(entry);
    if (topic.success) hints.push({ id: topic.data.id, title: topic.data.title, status: topic.data.status });
  }
  return hints;
}

/** Validates an answer against its shape; a mismatch is a `DaemonRpcError` with the bad-response code. */
export function parseWire<S extends z.ZodType>(schema: S, value: unknown, method: string): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DaemonRpcError(BAD_RESPONSE_CODE, `${method} answered with an unexpected shape`);
  }
  return parsed.data;
}
