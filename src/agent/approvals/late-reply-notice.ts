/**
 * Late-reply notice: when the owner answers `yes`/`no` to a request that already ended (expired, was
 * cancelled or became orphaned), the message does NOT go to the assistant as ordinary text, does not count as
 * a wrong code, and the owner receives one sentence. The text comes from the `ApprovalNoticeTexts` port.
 * No tool runs because of a late reply (reviving a request is handled elsewhere).
 */
import { randomBytes } from "node:crypto";
import type { SelfChatSender } from "../../core/agent-ports.js";
import { type ApprovalNoticeTexts, type LateReplyInfo, placeholderNoticeTexts } from "./notice-texts.js";

/** Port the `ApprovalService` calls; the real send sits behind it. */
export interface LateReplyNotifier {
  notify(info: LateReplyInfo): void;
}

/** Pre-assigned WhatsApp message id (same shape as `WaService`: `3EB0` + 32 hex). */
export function newSelfMessageId(): string {
  return `3EB0${randomBytes(16).toString("hex").toUpperCase()}`;
}

export interface LateReplyNotifierOptions {
  sender: Pick<SelfChatSender, "sendSelfText">;
  texts?: ApprovalNoticeTexts;
  /** Send failure (no content): the caller records it in the log and audit trail. */
  onError?: () => void;
}

export function createLateReplyNotifier(opts: LateReplyNotifierOptions): LateReplyNotifier {
  const texts = opts.texts ?? placeholderNoticeTexts;
  return {
    notify(info) {
      void (async () => {
        try {
          await opts.sender.sendSelfText({
            text: texts.lateReply(info),
            messageId: newSelfMessageId(),
            purpose: "notice",
          });
        } catch {
          opts.onError?.();
        }
      })();
    },
  };
}
