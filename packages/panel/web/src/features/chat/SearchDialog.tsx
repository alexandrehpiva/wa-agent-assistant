import type { ChatSearchResult } from "@wa-agent/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { Dialog } from "../../ui/Dialog.js";
import { authorOf } from "./QuoteBar.js";

type Outcome =
  | { status: "idle" }
  | { status: "searching" }
  | { status: "error" }
  | { status: "done"; query: string; results: ChatSearchResult[] };

/**
 * Search in the whole conversation (what the assistant has, not only what is loaded here). The words are sent as they
 * are; the assistant matches them. A hit opens its message in context: the list goes to it and highlights it. The input
 * and the hits are reachable with the keyboard (Down and Up move between them) and the count is announced.
 */
export function SearchDialog({
  onOpenResult,
  onClose,
}: {
  onOpenResult: (messageId: string) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [query, setQuery] = useState("");
  const [outcome, setOutcome] = useState<Outcome>({ status: "idle" });
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const generation = useRef(0);

  // A newer search wins: the answer of an older one is dropped.
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  async function submit() {
    const wanted = query.trim();
    if (wanted === "") return;
    const mine = ++generation.current;
    setOutcome({ status: "searching" });
    try {
      const results = await api.chatSearch(wanted);
      if (mine === generation.current) setOutcome({ status: "done", query: wanted, results });
    } catch {
      if (mine === generation.current) setOutcome({ status: "error" });
    }
  }

  const hits = () => [...(list.current?.querySelectorAll<HTMLElement>("button[data-hit]") ?? [])];

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      const first = hits()[0];
      if (first) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    const all = hits();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      all[Math.min(all.length - 1, at + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (at <= 0) input.current?.focus();
      else all[at - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      all[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      all.at(-1)?.focus();
    }
  }

  const done = outcome.status === "done" ? outcome : null;
  return (
    <Dialog title={t.chat.search.title} variant="sheet" onClose={onClose}>
      <search className="chat-search-form">
        <form
          className="chat-search-form-row"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="sr-only" htmlFor="chat-search-input">
            {t.chat.search.label}
          </label>
          <input
            ref={input}
            id="chat-search-input"
            className="chat-search-input"
            type="search"
            enterKeyHint="search"
            autoComplete="off"
            data-autofocus=""
            maxLength={200}
            placeholder={t.chat.search.placeholder}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
          <button type="submit" className="btn btn-primary" disabled={query.trim() === ""}>
            {t.chat.search.submit}
          </button>
        </form>
      </search>
      <p className="chat-search-hint">{t.chat.search.hint}</p>
      <div className="chat-search-body">
        {outcome.status === "searching" ? (
          <p className="loading" role="status">
            {t.chat.search.searching}
          </p>
        ) : null}
        {outcome.status === "error" ? (
          <p className="notice notice-error" role="alert">
            {t.chat.search.error}
          </p>
        ) : null}
        <p className="sr-only" role="status" aria-live="polite">
          {done === null
            ? ""
            : done.results.length === 0
              ? t.chat.search.empty
              : t.chat.search.results(done.results.length)}
        </p>
        {done !== null && done.results.length === 0 ? (
          <p className="chat-search-empty">{t.chat.search.empty}</p>
        ) : null}
        {done !== null && done.results.length > 0 ? (
          <ul
            ref={list}
            className="chat-search-results"
            aria-label={t.chat.search.resultsLabel}
            onKeyDown={onListKeyDown}
          >
            {done.results.map((hit) => {
              const who = authorOf(hit.role === "owner" ? "owner" : "assistant");
              const when = formatDateTime(hit.at);
              return (
                <li key={hit.messageId}>
                  <button
                    type="button"
                    className="chat-search-hit"
                    data-hit=""
                    aria-label={`${t.chat.search.open(who, when)}: ${hit.excerpt}`}
                    onClick={() => onOpenResult(hit.messageId)}
                  >
                    <span className="chat-search-hit-meta">
                      <span className="chat-search-hit-who">{who}</span>
                      <time dateTime={new Date(hit.at).toISOString()}>{when}</time>
                    </span>
                    <span className="chat-search-hit-text">{hit.excerpt}</span>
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
