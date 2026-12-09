/**
 * Delivery of a session notification's attachments to the owner's OWN chat. Each file goes out as an image or a
 * document, with a short caption that keeps the notification's session and authorship label (session name and
 * code, plus the unconfirmed-sender line when it came from the local command); the notification text goes
 * through the normal path and is sent BEFORE. The outbox copy is deleted after sending (successful or not).
 * A failure on one attachment does not stop the others.
 */
import type { SelfMediaInput } from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";
import { UNCONFIRMED_SENDER_LINE } from "../ingest.js";
import type { StagedAttachment } from "./attachments.js";
import type { StoredNotification } from "./ports.js";
import { safeSessionName, stripUnsafeChars } from "./text.js";

export interface AttachmentDeliveryDeps {
  send: (input: SelfMediaInput) => Promise<unknown>;
  discard: (items: readonly StagedAttachment[]) => Promise<void>;
  log?: (line: string) => void;
}

/** Caption of an attachment: session label, position and name (no control characters). */
export function attachmentCaption(
  n: Pick<StoredNotification, "sessionName" | "sessionCode" | "delegationId">,
  index: number,
  total: number,
  attachment: Pick<StagedAttachment, "displayName">,
): string {
  const code = stripUnsafeChars(n.sessionCode).replace(/\s+/g, "").slice(0, 8);
  const session = safeSessionName(n.sessionName);
  const head =
    total > 1
      ? t("sessionsNotify.attachmentDelivery.captionOf", {
          session,
          code,
          index: index + 1,
          total,
          name: attachment.displayName,
        })
      : t("sessionsNotify.attachmentDelivery.caption", { session, code, name: attachment.displayName });
  return n.delegationId.startsWith("local:") ? `${head}\n${UNCONFIRMED_SENDER_LINE}` : head;
}

export async function deliverAttachments(
  deps: AttachmentDeliveryDeps,
  notification: Pick<StoredNotification, "sessionName" | "sessionCode" | "delegationId">,
  attachments: readonly StagedAttachment[],
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  try {
    for (const [index, attachment] of attachments.entries()) {
      try {
        await deps.send({
          path: attachment.stagedPath,
          kind: attachment.kind,
          mimetype: attachment.mimetype,
          fileName: attachment.displayName,
          caption: attachmentCaption(notification, index, attachments.length, attachment),
        });
        sent += 1;
      } catch {
        failed += 1;
        deps.log?.(`notify attachment send failed kind=${attachment.kind}`);
      }
    }
  } finally {
    await deps.discard(attachments);
  }
  return { sent, failed };
}
