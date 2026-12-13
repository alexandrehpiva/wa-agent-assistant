import { CHAT_LIMITS, type ChatSummary } from "@wa-agent/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { Dialog } from "../../ui/Dialog.js";

type Mode = "view" | "edit" | "confirm-remove";
type Load = { status: "loading" } | { status: "error" } | { status: "ready"; summary: ChatSummary | null };

/**
 * The summary of the conversation: what the assistant carries into a new conversation when the current one gets long.
 * It is data the assistant wrote (or the owner corrected), shown as plain text and marked as such; it is never an
 * instruction to this screen. The owner may correct it or delete it (the next new conversation starts without one).
 * The text is read from the assistant when the window opens and again when another tab or a rotation changes it.
 */
export function SummaryDialog({
  summaryAt,
  contextPercent,
  onClose,
}: {
  /** When the summary the chat state knows was written (changes when it is written, edited or deleted elsewhere). */
  summaryAt: number | null;
  contextPercent: number | null;
  onClose: () => void;
}) {
  const api = useApi();
  const fieldId = useId();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [mode, setMode] = useState<Mode>("view");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const generation = useRef(0);

  const read = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const summary = await api.chatSummaryGet();
      if (mine !== generation.current) return;
      setLoad({ status: "ready", summary });
      if (modeRef.current === "edit") setMessage({ text: t.chat.summary.changedElsewhere, error: false });
    } catch {
      if (mine === generation.current) setLoad({ status: "error" });
    }
  }, [api]);

  // Once on opening, and again when the summary the state reports changes (another tab, a rotation).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `summaryAt` is the trigger, not a value `read` uses
  useEffect(() => {
    void read();
  }, [read, summaryAt]);

  const summary = load.status === "ready" ? load.summary : null;
  const over = text.length > CHAT_LIMITS.summaryMax;
  const blank = text.trim() === "";
  const unchanged = text === summary?.text;

  function startEdit() {
    if (summary === null) return;
    setText(summary.text);
    setMessage(null);
    setMode("edit");
  }

  async function save() {
    if (over || blank || busy) return;
    setBusy(true);
    try {
      const saved = await api.chatSummaryPut(text);
      setLoad({ status: "ready", summary: saved });
      setMode("view");
      setMessage({ text: t.chat.summary.saved, error: false });
    } catch {
      setMessage({ text: t.chat.summary.saveFailed, error: true });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    try {
      await api.chatSummaryDelete();
      setLoad({ status: "ready", summary: null });
      setMode("view");
      setMessage({ text: t.chat.summary.removeDone, error: false });
    } catch {
      setMode("view");
      setMessage({ text: t.chat.summary.removeFailed, error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t.chat.summary.title} variant="sheet" onClose={onClose}>
      <div className="chat-summary">
        {mode === "confirm-remove" ? (
          <section aria-label={t.chat.summary.removeTitle}>
            <h3 className="chat-summary-subtitle">{t.chat.summary.removeTitle}</h3>
            <p className="dialog-lead">{t.chat.summary.removeBody}</p>
            <div className="dialog-actions">
              <button type="button" className="btn" disabled={busy} onClick={() => setMode("view")}>
                {t.chat.summary.cancel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus=""
                disabled={busy}
                onClick={() => void remove()}
              >
                {t.chat.summary.removeConfirm}
              </button>
            </div>
          </section>
        ) : (
          <>
            <p className="dialog-lead">{t.chat.summary.lead}</p>
            {load.status === "loading" ? (
              <p className="loading" role="status">
                {t.chat.summary.loading}
              </p>
            ) : null}
            {load.status === "error" ? (
              <div className="notice notice-error" role="alert">
                <span>{t.chat.summary.loadError}</span>
                <button type="button" className="btn btn-quiet" onClick={() => void read()}>
                  {t.chat.summary.retry}
                </button>
              </div>
            ) : null}
            {load.status === "ready" && mode === "view" ? (
              summary === null ? (
                <p className="chat-summary-empty">{t.chat.summary.empty}</p>
              ) : (
                <>
                  <p className="chat-summary-meta">
                    <span className="chat-summary-badge" data-edited={summary.edited}>
                      {summary.edited ? t.chat.summary.editedByYou : t.chat.summary.generatedBy}
                    </span>
                    <time dateTime={new Date(summary.at).toISOString()}>
                      {t.chat.summary.writtenAt(formatDateTime(summary.at))}
                    </time>
                  </p>
                  {/* Plain text on purpose: the summary is data and is never read as Markdown or as an instruction. */}
                  <section className="chat-summary-text" aria-label={t.chat.summary.textLabel}>
                    {summary.text}
                  </section>
                </>
              )
            ) : null}
            {load.status === "ready" && mode === "edit" ? (
              <div className="chat-summary-edit">
                <label htmlFor={fieldId} className="chat-summary-label">
                  {t.chat.summary.textLabel}
                </label>
                <textarea
                  id={fieldId}
                  className="chat-summary-field"
                  data-autofocus=""
                  rows={10}
                  value={text}
                  aria-invalid={over || blank}
                  aria-describedby={`${fieldId}-count`}
                  onChange={(event) => setText(event.target.value)}
                />
                <p id={`${fieldId}-count`} className="chat-summary-count" data-over={over}>
                  {t.chat.summary.counter(text.length, CHAT_LIMITS.summaryMax)}
                </p>
                {over ? <p role="alert">{t.chat.summary.tooLong(CHAT_LIMITS.summaryMax)}</p> : null}
                {blank ? <p>{t.chat.summary.emptyText}</p> : null}
                <div className="dialog-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => setMode("view")}>
                    {t.chat.summary.cancel}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || over || blank || unchanged}
                    onClick={() => void save()}
                  >
                    {busy ? t.chat.summary.saving : t.chat.summary.save}
                  </button>
                </div>
              </div>
            ) : null}
            {message === null ? null : (
              <p className="chat-summary-message" role={message.error ? "alert" : "status"}>
                {message.text}
              </p>
            )}
            {load.status === "ready" && mode === "view" && summary !== null ? (
              <div className="dialog-actions">
                <button type="button" className="btn" onClick={() => setMode("confirm-remove")}>
                  {t.chat.summary.remove}
                </button>
                <button type="button" className="btn btn-primary" onClick={startEdit}>
                  {t.chat.summary.edit}
                </button>
              </div>
            ) : null}
            {contextPercent === null ? null : (
              <p className="chat-summary-context">{t.chat.summary.context(Math.round(contextPercent))}</p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
