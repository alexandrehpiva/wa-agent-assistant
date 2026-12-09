/**
 * Startup sweep: requests that were `pending` when the daemon went down no longer have a run or a waiting call.
 * Each row becomes `orphaned` (still within its deadline, can be revived) or `expired` (deadline passed), with
 * one `daemon_restarted` audit line and one log line, and the owner receives ONE notice, not one per row.
 * Metadata only: never the summary or the tool input.
 */
import type { AgentStore, Clock, SelfChatSender } from "../../core/agent-ports.js";
import type { ApprovalAuditEvent, ApprovalLogger } from "./approval-service.js";
import { newSelfMessageId } from "./late-reply-notice.js";
import { type ApprovalNoticeTexts, placeholderNoticeTexts } from "./notice-texts.js";

export interface RestartSweepOptions {
  store: Pick<AgentStore, "approvals">;
  sender: Pick<SelfChatSender, "sendSelfText">;
  clock: Clock;
  texts?: ApprovalNoticeTexts;
  audit?: (event: ApprovalAuditEvent) => void;
  logger?: ApprovalLogger;
}

export interface RestartSweepResult {
  swept: number;
  orphaned: number;
  expired: number;
  noticeSent: boolean;
}

export async function sweepPendingAtBoot(opts: RestartSweepOptions): Promise<RestartSweepResult> {
  const now = opts.clock.now();
  const rows = opts.store.approvals.listPending();
  let orphaned = 0;
  let expired = 0;
  for (const row of rows) {
    const status = now >= row.expiresAt ? "expired" : "orphaned";
    try {
      opts.store.approvals.update(row.id, { status, ...(status === "expired" ? { decidedAt: now } : {}) });
    } catch {
      // The row stays `pending` in the database; the next boot tries again.
      continue;
    }
    if (status === "expired") expired += 1;
    else orphaned += 1;
    opts.audit?.({
      kind: "daemon_restarted",
      at: now,
      runId: row.runId,
      toolUseId: row.toolUseId,
      toolName: row.toolName,
      tier: row.tier,
      approvalId: row.id,
      detail: status,
    });
    opts.logger?.info(
      { event: "approval_daemon_restarted", approvalId: row.id, runId: row.runId, status },
      "approval swept at boot",
    );
  }
  const swept = orphaned + expired;
  if (swept === 0) return { swept, orphaned, expired, noticeSent: false };
  const texts = opts.texts ?? placeholderNoticeTexts;
  try {
    await opts.sender.sendSelfText({
      text: texts.restart({ count: swept }),
      messageId: newSelfMessageId(),
      purpose: "notice",
    });
    return { swept, orphaned, expired, noticeSent: true };
  } catch {
    opts.audit?.({ kind: "send_failed", at: now, detail: "restart notice" });
    opts.logger?.warn(
      { event: "approval_send_failed", scope: "restart_notice" },
      "restart notice not delivered",
    );
    return { swept, orphaned, expired, noticeSent: false };
  }
}
