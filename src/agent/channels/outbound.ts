/**
 * What the pipeline says to the owner, as the channel interface takes it. The pipeline's outputs have three purposes:
 * the model's reply, a fixed notice from the daemon, and the line that echoes what a voice note said.
 */
import type { OutboundItem } from "../../core/channel-ports.js";

export type SpokenPurpose = "reply" | "notice" | "transcript_echo";

/** Notice code for what the daemon itself says (limits, pauses, boot notes); channels that know a code may draw it apart. */
export const DAEMON_NOTICE_CODE = "daemon_notice";

/** Codes of the notices a channel may word on its own (the chat shows them as a quiet line with its own text). */
export const NoticeCode = {
  AccountSwitched: "account_switched",
  UsageWait: "usage_wait",
  Paused: "paused",
} as const;

export function outboundText(
  text: string,
  purpose: SpokenPurpose,
  turnId: string | null,
  sourceMessageId?: string,
  noticeCode?: string,
): OutboundItem {
  if (purpose === "notice") return { kind: "notice", code: noticeCode ?? DAEMON_NOTICE_CODE, text, turnId };
  return {
    kind: "text",
    text,
    replyTo: null,
    turnId,
    purpose: purpose === "transcript_echo" ? "transcript_echo" : "reply",
    ...(sourceMessageId ? { sourceMessageId } : {}),
  };
}
