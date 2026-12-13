import { t } from "../../i18n/pt-BR.js";
import type { Attachments } from "./use-attachments.js";

/**
 * The files chosen for the message in the box: a small picture or an icon, the name, how far the upload is, and the
 * button to cancel, remove or try again.
 */
export function AttachmentChips({ attachments }: { attachments: Attachments }) {
  if (attachments.items.length === 0 && attachments.limitNote === null) return null;
  return (
    <div className="chat-attachments">
      {attachments.items.length === 0 ? null : (
        <ul className="chat-chips" aria-label={t.chat.attach.chipsLabel}>
          {attachments.items.map((item) => {
            const working = item.status === "preparing" || item.status === "uploading";
            const percent = Math.round(item.progress * 100);
            return (
              <li key={item.key} className="chat-chip" data-status={item.status}>
                {item.previewUrl === null ? (
                  <span className="chat-chip-icon" aria-hidden="true">
                    {item.kind === "audio" ? "♪" : "▤"}
                  </span>
                ) : (
                  <img className="chat-chip-thumb" src={item.previewUrl} alt="" />
                )}
                <span className="chat-chip-body">
                  <span className="chat-chip-name">{item.name}</span>
                  <span className="chat-chip-state" role={item.status === "failed" ? "alert" : undefined}>
                    {item.status === "preparing"
                      ? t.chat.attach.preparing
                      : item.status === "uploading"
                        ? t.chat.attach.uploading(percent)
                        : item.status === "failed"
                          ? (t.chat.attach.errors[item.error ?? "failed"] ?? t.chat.attach.errors.failed)
                          : t.chat.attach.done}
                  </span>
                  {item.status === "uploading" ? (
                    <progress
                      className="chat-chip-progress"
                      max={100}
                      value={percent}
                      aria-label={t.chat.attach.uploading(percent)}
                    />
                  ) : null}
                </span>
                {item.status === "failed" ? (
                  <button
                    type="button"
                    className="btn btn-quiet chat-chip-button"
                    aria-label={t.chat.attach.retry(item.name)}
                    onClick={() => attachments.retry(item.key)}
                  >
                    <span aria-hidden="true">↻</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-quiet chat-chip-button"
                  aria-label={working ? t.chat.attach.cancel(item.name) : t.chat.attach.remove(item.name)}
                  onClick={() => attachments.remove(item.key)}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {attachments.limitNote === null ? null : <p className="chat-attach-note">{attachments.limitNote}</p>}
      <p className="sr-only" role="status">
        {attachments.announcement}
      </p>
    </div>
  );
}
