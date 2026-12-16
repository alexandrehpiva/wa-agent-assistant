/** The refusal of a chat route (`details.reason` is a `ChatReason`), shared by the routes the panel calls. */
import type { ChatReason } from "@wa-agent/contracts";
import { WaError } from "./types.js";

/** The error code each refusal reason travels under; the panel maps the reason, the code is the daemon's own word. */
const CODE_BY_REASON: Readonly<Record<ChatReason, WaError["code"]>> = {
  channel_disabled: "POLICY_DENIED",
  already_resolved: "POLICY_DENIED",
  too_many_pins: "POLICY_DENIED",
  message_not_found: "NOT_FOUND",
  unsupported_type: "INVALID_INPUT",
  file_too_large: "INVALID_INPUT",
  quota_exceeded: "POLICY_DENIED",
  link_expired: "POLICY_DENIED",
  invalid_signature: "POLICY_DENIED",
  reply_other_conversation: "INVALID_INPUT",
  gate_denied: "POLICY_DENIED",
  gate_locked: "RATE_LIMITED",
  not_found: "NOT_FOUND",
  invalid_input: "INVALID_INPUT",
  code_required: "INVALID_INPUT",
  not_decidable: "INVALID_INPUT",
};

/** A refusal of a chat route: `details.reason` is the machine reason the panel maps to its own code and words. */
export function chatRefusal(
  reason: ChatReason,
  message: string,
  extra: Record<string, unknown> = {},
): WaError {
  return new WaError(CODE_BY_REASON[reason], message, { ...extra, reason });
}
