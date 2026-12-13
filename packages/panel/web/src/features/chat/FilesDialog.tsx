import { CHAT_LIMITS, type ChatFileEntry } from "@wa-agent/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { chatFileUrl } from "../../api/client.js";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { Dialog } from "../../ui/Dialog.js";

type Direction = "received" | "sent";

/** Files asked for at a time; the list asks for the next page when the owner scrolls near the end. */
const PAGE_SIZE = CHAT_LIMITS.fileListLimitDefault;
/** How near the end (px) the list asks for more. */
const NEAR_END_PX = 120;

interface Listing {
  files: ChatFileEntry[];
  status: "loading" | "ready" | "error";
  /** False once a page came back shorter than asked: nothing older is left. */
  more: boolean;
}

const EMPTY: Listing = { files: [], status: "loading", more: true };

/**
 * The tabs speak from the owner's side ("Recebidos" came from the assistant, "Enviados" went up from here); the
 * assistant's list names the same two sets from its own side (`received` is what the assistant received, the owner's
 * uploads). This table is the only place that turns one into the other.
 */
const WIRE_DIRECTION: Record<Direction, "received" | "sent"> = { received: "sent", sent: "received" };

/**
 * The files of the conversation: the ones the owner received (from the assistant or cited from WhatsApp) and the ones the
 * owner sent, newest first, in pages that load as the list scrolls. A row downloads the file or goes to its message.
 */
export function FilesDialog({
  onClose,
  onGoTo,
}: {
  onClose: () => void;
  onGoTo: (messageId: string) => void;
}) {
  const api = useApi();
  const [direction, setDirection] = useState<Direction>("received");
  const [listing, setListing] = useState<Listing>(EMPTY);
  const requesting = useRef(false);
  const generation = useRef(0);

  const load = useCallback(
    async (which: Direction, before: number | undefined) => {
      if (requesting.current) return;
      requesting.current = true;
      const mine = generation.current;
      try {
        const files = await api.chatFiles({
          direction: WIRE_DIRECTION[which],
          limit: PAGE_SIZE,
          ...(before === undefined ? {} : { before }),
        });
        if (mine !== generation.current) return;
        setListing((current) => ({
          files: before === undefined ? files : [...current.files, ...files],
          status: "ready",
          more: files.length >= PAGE_SIZE,
        }));
      } catch {
        if (mine === generation.current) setListing((current) => ({ ...current, status: "error" }));
      } finally {
        requesting.current = false;
      }
    },
    [api],
  );

  useEffect(() => {
    generation.current += 1;
    requesting.current = false;
    setListing(EMPTY);
    void load(direction, undefined);
  }, [direction, load]);

  function more() {
    const last = listing.files.at(-1);
    if (last === undefined || !listing.more || requesting.current) return;
    void load(direction, last.createdAt);
  }

  return (
    <Dialog title={t.chat.filesList.title} variant="sheet" onClose={onClose}>
      <div className="chat-files-tabs" role="tablist" aria-label={t.chat.filesList.tabs}>
        {(["received", "sent"] as const).map((which) => (
          <button
            key={which}
            type="button"
            role="tab"
            id={`files-tab-${which}`}
            aria-selected={direction === which}
            aria-controls="files-panel"
            className="btn chat-files-tab"
            data-active={direction === which}
            onClick={() => setDirection(which)}
          >
            {which === "received" ? t.chat.filesList.received : t.chat.filesList.sent}
          </button>
        ))}
      </div>
      <div
        id="files-panel"
        role="tabpanel"
        aria-labelledby={`files-tab-${direction}`}
        className="chat-files-scroll"
        onScroll={(event) => {
          const element = event.currentTarget;
          if (element.scrollHeight - element.scrollTop - element.clientHeight <= NEAR_END_PX) more();
        }}
      >
        {listing.status === "loading" && listing.files.length === 0 ? (
          <p className="loading" role="status">
            {t.chat.filesList.loading}
          </p>
        ) : null}
        {listing.status === "error" ? (
          <div className="notice notice-error" role="alert">
            <span>{t.chat.filesList.error}</span>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => void load(direction, listing.files.at(-1)?.createdAt)}
            >
              {t.chat.filesList.retry}
            </button>
          </div>
        ) : null}
        {listing.status === "ready" && listing.files.length === 0 ? (
          <p className="chat-empty">{t.chat.filesList.empty}</p>
        ) : null}
        <ul className="chat-files-list">
          {listing.files.map((file) => (
            <li key={`${file.id}-${file.createdAt}`} className="chat-files-item">
              {file.kind === "image" && file.available ? (
                <img className="chat-files-thumb" src={chatFileUrl(file.id)} alt="" loading="lazy" />
              ) : (
                <span className="chat-files-icon" aria-hidden="true">
                  {file.kind === "audio" ? "♪" : "▤"}
                </span>
              )}
              <span className="chat-files-info">
                <span className="chat-file-name">{file.name}</span>
                <span className="chat-file-size">
                  {file.available ? t.chat.file.size(file.size) : t.chat.file.unavailable} ·{" "}
                  {formatDateTime(file.createdAt)}
                </span>
              </span>
              <span className="chat-files-actions">
                {file.available ? (
                  <a
                    className="btn chat-small-button"
                    href={chatFileUrl(file.id)}
                    download={file.name}
                    aria-label={t.chat.file.downloadNamed(file.name)}
                  >
                    {t.chat.file.download}
                  </a>
                ) : null}
                {file.messageId === null ? null : (
                  <button
                    type="button"
                    className="btn btn-quiet chat-small-button"
                    onClick={() => {
                      onClose();
                      if (file.messageId !== null) onGoTo(file.messageId);
                    }}
                  >
                    {t.chat.filesList.goTo}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
        {listing.more && listing.status === "ready" && listing.files.length > 0 ? (
          <button type="button" className="btn chat-files-more" onClick={more}>
            {t.chat.filesList.more}
          </button>
        ) : null}
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose}>
          {t.chat.filesList.close}
        </button>
      </div>
    </Dialog>
  );
}
