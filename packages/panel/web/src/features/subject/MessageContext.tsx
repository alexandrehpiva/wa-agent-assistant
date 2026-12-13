import { useCallback } from "react";
import { ApiRequestError } from "../../api/errors.js";
import type { MessageView } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";

const NEIGHBOURS = 2;

function MessageLine({ message }: { message: MessageView }) {
  return (
    <li className="message-line" data-focus={message.focus}>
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

  if (loading) return <LoadingLine label={t.timeline.messageLoading} />;
  if (error && !data) {
    const gone = error instanceof ApiRequestError && error.code === "not_found";
    return <ErrorNotice message={gone ? t.timeline.messageUnavailable : t.timeline.messageError} />;
  }
  return (
    <section className="message-context" aria-label={t.timeline.messageHeading}>
      <ol className="message-lines">
        {(data ?? []).map((message) => (
          <MessageLine key={message.messageId} message={message} />
        ))}
      </ol>
    </section>
  );
}
