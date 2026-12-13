/** Shapes of the daemon's answers (only the fields the panel uses) and the mapping to the panel's own types. */
import { z } from "zod";
import type { SelfChatMessage } from "../contracts/domain.js";
import type { AssistantTopicHint } from "../contracts/ports.js";
import { BAD_RESPONSE_CODE, DaemonRpcError } from "./errors.js";

const messageSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  timestamp: z.number(),
  kind: z.string(),
  text: z.string().nullable(),
  quotedMessageId: z.string().nullable(),
  forwarded: z.boolean(),
});

export const statusSchema = z.object({
  state: z.string(),
  accountPhone: z.string().nullable(),
  latestSeq: z.number().int(),
});

export const pageSchema = z.object({
  items: z.array(messageSchema),
  nextCursor: z.string().nullable(),
});

export const newMessagesSchema = z.object({
  items: z.array(messageSchema),
  cursor: z.number().int(),
  /** Present when the daemon leaves the self chat out of the long poll. */
  notice: z.string().optional(),
});

export const contextSchema = z.array(messageSchema);

const topicSchema = z.object({ id: z.string(), title: z.string(), status: z.string() });
export const topicsSchema = z.array(z.unknown());

export const simulateSchema = z.object({
  decision: z.object({
    trigger: z.boolean(),
    reason: z.string().optional(),
  }),
  runId: z.string().nullable(),
});

type WireMessage = z.infer<typeof messageSchema>;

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
    const topic = topicSchema.safeParse(entry);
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
