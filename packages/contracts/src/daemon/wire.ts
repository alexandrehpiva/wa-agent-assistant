/**
 * Shapes of the daemon's answers that the panel reads (only the fields it uses; unknown fields are dropped), and the
 * machine codes the daemon gives when it does not take a request. The sentences shown to people for these codes
 * belong to each application, not to this package.
 */
import { z } from "zod";

export const wireMessageSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  timestamp: z.number(),
  kind: z.string(),
  text: z.string().nullable(),
  quotedMessageId: z.string().nullable(),
  forwarded: z.boolean(),
});
export type WireMessage = z.infer<typeof wireMessageSchema>;

export const wireStatusSchema = z.object({
  state: z.string(),
  accountPhone: z.string().nullable(),
  latestSeq: z.number().int(),
});

export const wirePageSchema = z.object({
  items: z.array(wireMessageSchema),
  nextCursor: z.string().nullable(),
});

export const wireNewMessagesSchema = z.object({
  items: z.array(wireMessageSchema),
  cursor: z.number().int(),
  /** Present when the daemon leaves the self chat out of the long poll. */
  notice: z.string().optional(),
});

export const wireContextSchema = z.array(wireMessageSchema);

export const wireTopicSchema = z.object({ id: z.string(), title: z.string(), status: z.string() });
/** The topic list is only a hint, so the panel reads its entries one by one and skips those that do not fit. */
export const wireTopicsSchema = z.array(z.unknown());

export const wireSimulateSchema = z.object({
  decision: z.object({
    trigger: z.boolean(),
    reason: z.string().optional(),
  }),
  runId: z.string().nullable(),
});

/** Machine codes the daemon gives for a request it did not take (an enumeration, never free text). */
export const AskRefusalCode = {
  Paused: "paused",
  Disabled: "disabled",
  RateLimited: "rate_limited",
  UsageWait: "usage_wait",
  Duplicate: "duplicate",
  Stale: "stale",
  Empty: "empty",
  TooLarge: "too_large",
  UnsupportedKind: "unsupported_kind",
  CommandHandled: "command_handled",
  Forwarded: "forwarded",
  SignaturePrefix: "signature_prefix",
  OwnReply: "own_reply",
  DaemonSent: "daemon_sent",
  LoneCode: "lone_code",
  NotFromMe: "not_from_me",
  NotSelfChat: "not_self_chat",
} as const;
export type AskRefusalCode = (typeof AskRefusalCode)[keyof typeof AskRefusalCode];
export const ASK_REFUSAL_CODES = Object.values(AskRefusalCode) as [AskRefusalCode, ...AskRefusalCode[]];

/** The error codes of the assistant's daemon envelope (`error.code`), as the assistant defines them. */
export const DaemonErrorCode = {
  NotConnected: "NOT_CONNECTED",
  LoggedOut: "LOGGED_OUT",
  PolicyDenied: "POLICY_DENIED",
  RateLimited: "RATE_LIMITED",
  NotFound: "NOT_FOUND",
  AmbiguousChat: "AMBIGUOUS_CHAT",
  InvalidInput: "INVALID_INPUT",
  Unsupported: "UNSUPPORTED",
  DriverError: "DRIVER_ERROR",
  Internal: "INTERNAL",
} as const;
export type DaemonErrorCode = (typeof DaemonErrorCode)[keyof typeof DaemonErrorCode];

/** Code used when a daemon answer is not an envelope or does not have the expected shape. */
export const BAD_RESPONSE_CODE = "BAD_RESPONSE";
