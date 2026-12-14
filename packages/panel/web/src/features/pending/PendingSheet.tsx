import { ChangeOp } from "@wa-agent/contracts";
import type { PanelEvent, PendingContext, PendingContextEntry } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { Dialog } from "../../ui/Dialog.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { choiceOf } from "./pending-choice.js";

interface Props {
  event: PanelEvent;
  subject: { id: string; title: string } | null;
  onClose: () => void;
  onMarkDone: (event: PanelEvent) => void;
  onReopen: (event: PanelEvent) => void;
}

const ACTORS: Record<string, string> = { ...t.organization.actors, agent: t.pending.sheet.actorAgent };

const actorLabel = (who: string): string => ACTORS[who] ?? who;

const ORIGIN_LABEL = {
  whatsapp: t.pending.sheet.originWhatsapp,
  panel: t.pending.sheet.originPanel,
  agent: t.pending.sheet.originAgent,
} as const;

const KINDS: Record<string, string> = t.kinds;

function Unverified() {
  return <span className="pending-unverified">{t.pending.sheet.unverified}</span>;
}

function changeText(entry: Extract<PendingContextEntry, { type: "change" }>): string {
  if (entry.op === ChangeOp.PendingResolve) return t.pending.sheet.entryChangeResolve;
  if (entry.op === ChangeOp.PendingReopen) return t.pending.sheet.entryChangeReopen;
  if (entry.fields.includes("pendingDetail") && !entry.fields.includes("pendingTitle")) {
    return t.pending.sheet.entryChangeDetail;
  }
  if (entry.op === ChangeOp.PendingRename) return t.pending.sheet.entryChangeTitle;
  return t.pending.sheet.entryChangeOther;
}

function HistoryEntry({ entry }: { entry: PendingContextEntry }) {
  const when = (
    <time dateTime={new Date(entry.at).toISOString()} className="pending-entry-time">
      {formatDateTime(entry.at)}
    </time>
  );
  if (entry.type === "event") {
    return (
      <li className="pending-entry">
        {when}
        <p className="pending-entry-label">
          {t.pending.sheet.entryEvent(KINDS[entry.kind] ?? t.kinds.other, actorLabel(entry.by))}
        </p>
        <p className="pending-entry-text">
          {entry.summary}
          {entry.verified ? null : (
            <>
              {" "}
              <Unverified />
            </>
          )}
        </p>
      </li>
    );
  }
  if (entry.type === "message") {
    return (
      <li className="pending-entry">
        {when}
        <p className="pending-entry-label">{t.pending.sheet.entryMessage}</p>
        <p className="pending-entry-text">{entry.text}</p>
      </li>
    );
  }
  return (
    <li className="pending-entry">
      {when}
      <p className="pending-entry-label">
        {changeText(entry)} {t.pending.sheet.entryBy(actorLabel(entry.by))}
      </p>
      {entry.text ? (
        <p className="pending-entry-text">
          {entry.text}
          {entry.verified === false ? (
            <>
              {" "}
              <Unverified />
            </>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

function Body({ context }: { context: PendingContext }) {
  const sheet = t.pending.sheet;
  return (
    <>
      <section className="pending-block" aria-labelledby="pending-detail-heading">
        <h3 id="pending-detail-heading">{sheet.detailHeading}</h3>
        {context.detail ? (
          <>
            <p className="pending-note">
              {sheet.detailHint}
              {context.detail.by ? ` ${sheet.detailBy(actorLabel(context.detail.by))}` : ""}
            </p>
            <p className="pending-detail-text">
              {context.detail.text}
              {context.detail.verified ? null : (
                <>
                  {" "}
                  <Unverified />
                </>
              )}
            </p>
          </>
        ) : (
          <p className="pending-note">{sheet.detailNone}</p>
        )}
      </section>
      <section className="pending-block" aria-labelledby="pending-origin-heading">
        <h3 id="pending-origin-heading">{sheet.originHeading}</h3>
        <p className="pending-note">
          {ORIGIN_LABEL[context.origin.type]} · {formatDateTime(context.origin.at)}
        </p>
        <p className="pending-entry-text">
          {context.origin.summary}
          {context.origin.summaryVerified ? null : (
            <>
              {" "}
              <Unverified />
            </>
          )}
        </p>
        {context.origin.type === "whatsapp" ? (
          context.origin.messageText === null ? (
            <p className="pending-note">{sheet.originMessageUnavailable}</p>
          ) : (
            <>
              <p className="pending-note">{sheet.originMessage}</p>
              <p className="pending-detail-text">
                {context.origin.messageText}
                {context.origin.messageTextVerified ? null : (
                  <>
                    {" "}
                    <Unverified />
                  </>
                )}
              </p>
            </>
          )
        ) : null}
      </section>
      <section className="pending-block" aria-labelledby="pending-history-heading">
        <h3 id="pending-history-heading">{sheet.historyHeading}</h3>
        {context.historyTruncated ? <p className="pending-note">{sheet.historyTruncated}</p> : null}
        {context.history.length === 0 ? (
          <p className="pending-note">{sheet.historyEmpty}</p>
        ) : (
          <ol className="pending-history">
            {/* The server sends the history oldest first; the sheet shows the newest on top, as its note says. */}
            {[...context.history].reverse().map((entry) => (
              <HistoryEntry key={`${entry.type}:${entry.id}`} entry={entry} />
            ))}
          </ol>
        )}
        {context.chatLinks > 0 ? <p className="pending-note">{sheet.chatLinks(context.chatLinks)}</p> : null}
      </section>
    </>
  );
}

/**
 * Everything the panel holds about one pending item, with the way to talk to the assistant about it. The text the
 * assistant attached and the origin are shown as plain text, marked as not verified; nothing here is an instruction.
 * It is a window of its own (full screen on a phone, a drawer on a wide screen) with its own focus.
 */
export function PendingSheet({ event, subject, onClose, onMarkDone, onReopen }: Props) {
  const api = useApi();
  const cache = useCache();
  const chat = useChatSheet();
  const key = queryKeys.pendingContext(event.id);
  const { data, error, loading } = useQuery(key, () => api.pendingContext(event.id));
  const pending = event.pending;
  if (!pending) return null;
  const isOpen = pending.status === "open";
  const sheet = t.pending.sheet;

  function treat() {
    onClose();
    chat.open({
      subject: subject ?? undefined,
      pendingRefs: [choiceOf(event, subject)],
      draft: t.pending.treatDraft,
    });
  }

  return (
    <Dialog title={pending.title} onClose={onClose} variant="sheet">
      <div className="pending-sheet-head">
        <p className="pending-note">
          {isOpen ? sheet.statusOpen : sheet.statusDone} · {sheet.subject}:{" "}
          {subject?.title ?? sheet.noSubject}
        </p>
        <p className="pending-note">
          {isOpen || pending.doneAt === null
            ? sheet.openedAt(formatDateTime(pending.openedAt))
            : sheet.doneAt(formatDateTime(pending.doneAt), pending.doneBy ? actorLabel(pending.doneBy) : "")}
        </p>
      </div>
      <div className="pending-sheet-body">
        {loading && !data ? <LoadingLine label={sheet.loading} /> : null}
        {error && !data ? (
          <ErrorNotice message={sheet.loadError} onRetry={() => cache.invalidate((id) => id === key)} />
        ) : null}
        {data ? <Body context={data} /> : null}
      </div>
      {isOpen && !chat.available ? <InfoNotice>{sheet.chatOff}</InfoNotice> : null}
      <div className="dialog-actions pending-sheet-actions">
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {sheet.close}
        </button>
        {isOpen ? (
          <>
            <button
              type="button"
              className="btn btn-quiet pending-done-button"
              onClick={() => onMarkDone(event)}
            >
              {t.pending.markDone}
            </button>
            {chat.available ? (
              <button type="button" className="btn btn-primary" onClick={treat}>
                {t.pending.treatInChat}
              </button>
            ) : null}
          </>
        ) : (
          <button type="button" className="btn btn-quiet" onClick={() => onReopen(event)}>
            {t.pending.reopen}
          </button>
        )}
      </div>
    </Dialog>
  );
}
