import { useCallback, useId, useState } from "react";
import { ApiRequestError } from "../../api/errors.js";
import type { MessageView } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";

const NEIGHBOURS = 2;

function MessageLine({ message, noteId }: { message: MessageView; noteId?: string }) {
  return (
    <li
      className="message-line"
      data-focus={message.focus}
      aria-describedby={message.focus ? undefined : noteId}
    >
      {message.focus ? <span className="message-line-label">{t.timeline.eventMessageLabel}</span> : null}
      <time dateTime={new Date(message.at).toISOString()}>{formatDateTime(message.at)}</time>
      {message.text === null ? (
        <p className="message-text message-text-empty">{t.timeline.messageNoText}</p>
      ) : (
        <p className="message-text">{message.text}</p>
      )}
    </li>
  );
}

/** The original message and its neighbours. The text is untrusted: it is only ever rendered as plain text. */
export function MessageContext({ eventId }: { eventId: string }) {
  const api = useApi();
  const fetcher = useCallback(() => api.eventMessages(eventId, NEIGHBOURS), [api, eventId]);
  const { data, error, loading } = useQuery(queryKeys.message(eventId), fetcher);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const noteId = useId();

  if (loading) return <LoadingLine label={t.timeline.messageLoading} />;
  if (error && !data) {
    const gone = error instanceof ApiRequestError && error.code === "not_found";
    return <ErrorNotice message={gone ? t.timeline.messageUnavailable : t.timeline.messageError} />;
  }
  const messages = data ?? [];
  const hasFocus = messages.some((message) => message.focus);
  // Without a marked message nothing can be told apart, so every message shows as it is.
  const neighbours = hasFocus ? messages.filter((message) => !message.focus).length : 0;
  const shown = hasFocus && !expanded ? messages.filter((message) => message.focus) : messages;
  return (
    <section className="message-context" aria-label={t.timeline.messageHeading}>
      {neighbours > 0 ? (
        <button
          type="button"
          className="btn btn-quiet message-neighbours-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t.timeline.hideNeighbours : t.timeline.showNeighbours}
        </button>
      ) : null}
      {expanded && neighbours > 0 ? (
        <p className="message-neighbours-note" id={noteId}>
          {t.timeline.neighboursLabel}
        </p>
      ) : null}
      <ol className="message-lines" id={listId}>
        {shown.map((message) => (
          <MessageLine key={message.messageId} message={message} noteId={noteId} />
        ))}
      </ol>
    </section>
  );
}
