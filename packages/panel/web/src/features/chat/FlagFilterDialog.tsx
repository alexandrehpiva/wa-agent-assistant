import { CHAT_FLAGS, type ChatFlag, type ChatFlaggedResult } from "@wa-agent/contracts";
import { useEffect, useRef, useState } from "react";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { Dialog } from "../../ui/Dialog.js";
import { FLAG_GLYPHS, FlagMark, flagName } from "./flags.js";
import { authorOf } from "./QuoteBar.js";

type Outcome =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "done"; flag: ChatFlag; results: ChatFlaggedResult[] };

/**
 * Lists the messages of the whole conversation that carry one flag (what the assistant has, not only what is loaded).
 * The chosen flag is kept by the sheet, so the filter is still there when the window is opened again, until "Limpar
 * filtro". A tap on a message goes to its place in the conversation, like a pinned message or a search hit.
 */
export function FlagFilterDialog({
  flag,
  onChange,
  onOpenResult,
  onClose,
}: {
  flag: ChatFlag | null;
  onChange: (flag: ChatFlag | null) => void;
  onOpenResult: (messageId: string) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [outcome, setOutcome] = useState<Outcome>({ status: "idle" });
  const generation = useRef(0);

  // A newer choice wins: the answer of an older one is dropped.
  useEffect(() => {
    const mine = ++generation.current;
    if (flag === null) {
      setOutcome({ status: "idle" });
      return;
    }
    setOutcome({ status: "loading" });
    api.chatFlagged(flag).then(
      (results) => {
        if (mine === generation.current) setOutcome({ status: "done", flag, results });
      },
      () => {
        if (mine === generation.current) setOutcome({ status: "error" });
      },
    );
    return () => {
      generation.current += 1;
    };
  }, [api, flag]);

  const done = outcome.status === "done" ? outcome : null;
  return (
    <Dialog title={t.chat.flags.filter.title} variant="sheet" onClose={onClose}>
      <fieldset className="chat-flag-filter">
        <legend className="sr-only">{t.chat.flags.filter.label}</legend>
        {CHAT_FLAGS.map((option) => (
          <button
            key={option}
            type="button"
            className="btn chat-flag-toggle"
            data-flag={option}
            data-autofocus={option === (flag ?? CHAT_FLAGS[0]) ? "" : undefined}
            aria-pressed={flag === option}
            onClick={() => onChange(flag === option ? null : option)}
          >
            <span className="chat-flag-glyph" aria-hidden="true">
              {FLAG_GLYPHS[option]}
            </span>
            <span className="chat-flag-name">{flagName(option)}</span>
          </button>
        ))}
        <button
          type="button"
          className="btn btn-quiet"
          disabled={flag === null}
          onClick={() => onChange(null)}
        >
          {t.chat.flags.filter.clear}
        </button>
      </fieldset>
      <div className="chat-search-body">
        {outcome.status === "idle" ? <p className="chat-search-hint">{t.chat.flags.filter.none}</p> : null}
        {outcome.status === "loading" ? (
          <p className="loading" role="status">
            {t.chat.flags.filter.loading}
          </p>
        ) : null}
        {outcome.status === "error" ? (
          <p className="notice notice-error" role="alert">
            {t.chat.flags.filter.error}
          </p>
        ) : null}
        <p className="sr-only" role="status" aria-live="polite">
          {done === null
            ? ""
            : done.results.length === 0
              ? t.chat.flags.filter.empty(flagName(done.flag))
              : t.chat.flags.filter.results(done.results.length, flagName(done.flag))}
        </p>
        {done !== null && done.results.length === 0 ? (
          <p className="chat-search-empty">{t.chat.flags.filter.empty(flagName(done.flag))}</p>
        ) : null}
        {done !== null && done.results.length > 0 ? (
          <ul className="chat-search-results" aria-label={t.chat.flags.filter.resultsLabel}>
            {done.results.map((hit) => {
              const who = authorOf(hit.role === "owner" ? "owner" : "assistant");
              const when = formatDateTime(hit.at);
              return (
                <li key={hit.messageId}>
                  <button
                    type="button"
                    className="chat-search-hit"
                    data-hit=""
                    aria-label={`${t.chat.flags.filter.open(who, when)}: ${hit.excerpt}`}
                    onClick={() => onOpenResult(hit.messageId)}
                  >
                    <span className="chat-search-hit-meta">
                      <span className="chat-search-hit-who">{who}</span>
                      <time dateTime={new Date(hit.at).toISOString()}>{when}</time>
                    </span>
                    <span className="chat-search-hit-text">{hit.excerpt}</span>
                    <span className="chat-flags-inline">
                      {hit.flags.map((mark) => (
                        <FlagMark key={mark} flag={mark} />
                      ))}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </Dialog>
  );
}
