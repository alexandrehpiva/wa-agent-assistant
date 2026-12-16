/**
 * The machine reasons the assistant gives (`details.reason`) when a chat route refuses a request, and the panel code
 * each one becomes. The assistant never words them for people: the panel maps the reason to its error code and its own
 * catalog words it.
 */
import { PanelErrorCode, RuleCode } from "../panel/errors.js";

export const ChatReason = {
  ChannelDisabled: "channel_disabled",
  AlreadyResolved: "already_resolved",
  TooManyPins: "too_many_pins",
  MessageNotFound: "message_not_found",
  UnsupportedType: "unsupported_type",
  FileTooLarge: "file_too_large",
  QuotaExceeded: "quota_exceeded",
  LinkExpired: "link_expired",
  InvalidSignature: "invalid_signature",
  ReplyOtherConversation: "reply_other_conversation",
  /** A wrong authenticator code; `details.attemptsLeft` says how many tries remain. */
  GateDenied: "gate_denied",
  /** The gate stopped taking codes (too many wrong ones); the panel answers `rate_limited`. */
  GateLocked: "gate_locked",
  /** The gate or approval named does not exist or belongs to no open request. */
  NotFound: "not_found",
  InvalidInput: "invalid_input",
  /** A decision on a request that needs the authenticator code came without it. */
  CodeRequired: "code_required",
  /** The request exists but the panel cannot decide it (it is answered on WhatsApp). */
  NotDecidable: "not_decidable",
} as const;
export type ChatReason = (typeof ChatReason)[keyof typeof ChatReason];
export const CHAT_REASONS = Object.values(ChatReason) as [ChatReason, ...ChatReason[]];

/** What the panel answers for each reason: the code and, for a rule violation, the rule. */
export const CHAT_REASON_TO_ERROR: Readonly<Record<ChatReason, { code: PanelErrorCode; rule?: RuleCode }>> = {
  channel_disabled: { code: PanelErrorCode.ChannelDisabled },
  already_resolved: { code: PanelErrorCode.AlreadyResolved },
  too_many_pins: { code: PanelErrorCode.TooManyPins },
  message_not_found: { code: PanelErrorCode.MessageNotFound },
  unsupported_type: { code: PanelErrorCode.UnsupportedType },
  file_too_large: { code: PanelErrorCode.FileTooLarge },
  quota_exceeded: { code: PanelErrorCode.QuotaExceeded },
  link_expired: { code: PanelErrorCode.LinkExpired },
  invalid_signature: { code: PanelErrorCode.InvalidSignature },
  reply_other_conversation: { code: PanelErrorCode.RuleViolation, rule: RuleCode.ReplyOtherConversation },
  gate_denied: { code: PanelErrorCode.GateDenied },
  gate_locked: { code: PanelErrorCode.RateLimited },
  not_found: { code: PanelErrorCode.NotFound },
  invalid_input: { code: PanelErrorCode.InvalidInput },
  code_required: { code: PanelErrorCode.InvalidInput },
  not_decidable: { code: PanelErrorCode.InvalidInput },
};
